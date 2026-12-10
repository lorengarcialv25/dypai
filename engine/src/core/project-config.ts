import { logger } from "./logger";
import { encryptCacheBlob, decryptCacheBlob } from "./config-crypto";
import { isPoolMode } from "./pool-mode";
import { getSettings } from "./config";
import { decryptPlatformValue } from "./platform-keys";

// Re-exported from leaf modules for backward compatibility (RT-3: keeps
// project-config a non-circular hub). Prefer importing from the leaves directly.
export { encryptCacheBlob, decryptCacheBlob, isPoolMode };

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ProjectConfig {
  project_id: string;
  organization_id: string;
  database_url: string;
  encryption_key: string;
  jwt_secret: string;
  project_api_key: string;
  storage_service_role_key: string;
  engine_base_url: string;
  // Verified custom domains (status='active' in control-plane project_domains).
  // Used to build per-project auth trustedOrigins so OAuth can only redirect
  // back to domains this app actually owns.
  custom_domains?: string[];
  // App identity (used to auto-derive the managed email sender, etc.)
  frontend_slug?: string;
  project_name?: string;
  // Plan limits
  limit_storage_gb: number;
  js_code_max_timeout_ms: number;
  js_code_max_db_calls: number;
  js_code_max_http_calls: number;
  js_code_max_storage_calls: number;
  js_code_max_dypai_calls: number;
  /** Techo de filas para SQL v2 `many`; null = usar QUERY_RESULT_V2_MAX_ROWS. */
  db_max_rows?: number | null;
  /** statement_timeout (ms) por plan para consultas SQL v2; null = QUERY_RESULT_V2_STATEMENT_TIMEOUT_MS. */
  db_statement_timeout_ms?: number | null;
  // Pool plan controls
  rate_limit_rps: number;
  max_concurrency: number;
  workflow_timeout_seconds: number;
  plan_priority: number;
  max_endpoints: number;
  /** Size weight from plan_config (Nano 1 · Micro 4 · Small 10 · Medium 20 · High 40). Drives the derived Compute CPU budget. */
  capacity_weight?: number;
  subscription_plan: string;

  // Plataforma/billing del proyecto (CP) — para el platform widget de las
  // verticales (trial countdown, paywall, tope de usuarios). Ver
  // /api/v0/_platform/status. Nullable en proyectos no verticales.
  billing_state: string | null;
  billing_subscription_id: string | null;
  trial_ends_at: string | null;
  vertical_slug: string | null;
  plan_tier: string | null;
  end_users_limit: number | null;
  /** Temporary capacity while billing_state=trialing; distinct from plan cap. */
  trial_end_users_limit?: number | null;
  // Managed email (dypai_mail) monthly send quota. <=0 / undefined = unlimited.
  email_monthly_limit?: number;
  // CF Functions (edge javascript_code) monthly invocation quota. <=0 / undefined = unlimited.
  cf_max_invocations_per_month?: number;
  // Managed AI plan controls
  ai_managed_enabled: boolean;
  ai_monthly_included_usd: number;
  ai_monthly_hard_limit_usd: number;
  ai_markup_rate: number;
  ai_rate_limit_rpm: number;
  ai_max_output_tokens: number;
  ai_enabled_models: string[];
  /** Semantic alias → OpenRouter model_id (cheap, fast, balanced, smart, …). */
  ai_model_aliases: Record<string, string>;
  // Worker config
  async_execution_enabled: boolean;
  sync_response_with_workers: boolean;
  worker_concurrency: number;
  // Auth config
  allow_public_signup: boolean;
  require_email_verification: boolean;
  send_verification_on_signup: boolean;
  password_min_length: number;
  session_duration_seconds: number;
  auth_redirect_url: string;
  // Email
  email_provider: string;
  resend_api_key: string;
  smtp_host: string;
  smtp_port: string;
  smtp_user: string;
  smtp_pass: string;
  smtp_admin_email: string;
  smtp_sender_name: string;
  subject_verification: string;
  subject_password_reset: string;
  subject_email_change: string;
  subject_magic_link: string;
  subject_invite?: string;
  // Email templates (custom HTML, null = use default)
  template_verification?: string;
  template_recovery?: string;
  template_email_change?: string;
  template_magic_link?: string;
  template_invite?: string;
}

// ─── LRU Cache ───────────────────────────────────────────────────────────────

const MAX_LRU_ENTRIES = 500;
const LRU_TTL_MS = 5 * 60 * 1000; // 5 minutes

interface LRUEntry {
  config: ProjectConfig;
  expiresAt: number;
}

// Map preserves insertion order, we use that for LRU eviction
const lruCache = new Map<string, LRUEntry>();

function lruGet(projectId: string): ProjectConfig | null {
  const entry = lruCache.get(projectId);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    lruCache.delete(projectId);
    return null;
  }
  // Move to end (most recently used)
  lruCache.delete(projectId);
  lruCache.set(projectId, entry);
  return entry.config;
}

function lruSet(projectId: string, config: ProjectConfig): void {
  // Evict oldest if at capacity
  if (lruCache.size >= MAX_LRU_ENTRIES) {
    const oldest = lruCache.keys().next().value;
    if (oldest) lruCache.delete(oldest);
  }
  lruCache.set(projectId, {
    config,
    expiresAt: Date.now() + LRU_TTL_MS,
  });
}

// ─── Redis Cache ─────────────────────────────────────────────────────────────

const REDIS_TTL_SECONDS = 300; // 5 minutes
const REDIS_PREFIX = "project_config:";
const REDIS_INVALIDATION_CHANNEL = "project_config:invalidate";

let invalidationSub: any = null;

// C12 config-cache crypto (encryptCacheBlob/decryptCacheBlob, AES-256-GCM) now
// lives in the side-effect-free ./config-crypto leaf (RT-3) and is re-exported
// above for backward compatibility.

async function redisGet(projectId: string): Promise<ProjectConfig | null> {
  const { redisClient } = await import("./redis");
  const redis = redisClient.getClient();
  if (!redis) return null;
  try {
    const data = await redis.get(REDIS_PREFIX + projectId);
    if (!data) return null;
    const plain = decryptCacheBlob(data);
    return plain ? JSON.parse(plain) : null;
  } catch {
    return null;
  }
}

async function redisSet(projectId: string, config: ProjectConfig): Promise<void> {
  const { redisClient } = await import("./redis");
  const redis = redisClient.getClient();
  if (!redis) return;
  try {
    await redis.setex(REDIS_PREFIX + projectId, REDIS_TTL_SECONDS, encryptCacheBlob(JSON.stringify(config)));
  } catch {
    // silent
  }
}

// ─── Config Database ─────────────────────────────────────────────────────────
//
// The pool engine connects to the control plane database to resolve platform
// metadata: project DB URL, engine keys, plan limits, and runtime endpoints.
// App-level auth behavior lives inside each project DB in system.auth_config.

import postgres from "postgres";

let configDb: ReturnType<typeof postgres> | null = null;

function getConfigDb() {
  if (!configDb) {
    const url = getSettings().CONFIG_DATABASE_URL;
    if (!url) throw new Error("CONFIG_DATABASE_URL is required in pool mode");
    configDb = postgres(url, {
      max: getSettings().CONFIG_DB_POOL_MAX,
      idle_timeout: 30,
      connect_timeout: 10,
      prepare: false, // Required for Supabase Transaction mode (port 6543)
    });
  }
  return configDb;
}

// ─── Fernet Decryption (same as API's encrypt_data/decrypt_data) ─────────────
//
// Platform keys (primary + PLATFORM_ENCRYPTION_KEYS_PREVIOUS) live in the
// ./platform-keys leaf. A Fernet-shaped value no key opens THROWS (fetchFromDb
// turns it into "configuration temporarily unavailable"): returning the raw
// ciphertext would hand it out as the project's jwt_secret / DB URL / key.
// Values without Fernet shape are legacy plaintext and pass through.

export function decryptSafe(value: string | null | undefined, field = "value"): string {
  if (!value) return "";
  const decrypted = decryptPlatformValue(value, field);
  // Remove surrounding quotes if present (Fernet-encrypted JSON strings)
  if (typeof decrypted === "string" && decrypted.startsWith('"') && decrypted.endsWith('"')) {
    return decrypted.slice(1, -1);
  }
  return String(decrypted);
}

async function fetchEnabledAiModels(
  db: ReturnType<typeof postgres>,
): Promise<string[]> {
  try {
    const rows = await db`
      SELECT model_id
      FROM ai_model_catalog
      WHERE enabled = true
      ORDER BY sort_order, provider_name, display_name, model_id
    `;

    return rows
      .map((row) => String(row.model_id || "").trim())
      .filter(Boolean);
  } catch (error) {
    logger.warn("AI model catalog unavailable; using empty allowlist", error);
    return [];
  }
}

async function fetchAiModelAliases(
  db: ReturnType<typeof postgres>,
): Promise<Record<string, string>> {
  try {
    const rows = await db`
      SELECT a.alias, a.model_id
      FROM ai_model_aliases a
      JOIN ai_model_catalog c ON c.model_id = a.model_id
      WHERE c.enabled = true
      ORDER BY a.alias
    `;

    const aliases: Record<string, string> = {};
    for (const row of rows) {
      const alias = String(row.alias || "").trim().toLowerCase();
      const modelId = String(row.model_id || "").trim();
      if (alias && modelId) aliases[alias] = modelId;
    }
    return aliases;
  } catch (error) {
    logger.warn("AI model aliases unavailable; using empty map", error);
    return {};
  }
}

// Verified custom domains for a project (control-plane project_domains,
// status='active'). Best-effort: never blocks config loading — an empty list
// just means auth trusts only the dypai.app subdomain + configured redirect.
async function fetchActiveCustomDomains(db: ReturnType<typeof getConfigDb>, projectId: string): Promise<string[]> {
  try {
    const rows = await db`
      SELECT domain
      FROM project_domains
      WHERE project_id = ${projectId}
        AND status = 'active'
    `;
    return rows
      .map((r: { domain?: string }) => String(r.domain || "").trim().toLowerCase())
      .filter(Boolean);
  } catch (error) {
    logger.warn("Custom domains unavailable for auth trustedOrigins; using empty list", error);
    return [];
  }
}

// ─── Database Query ──────────────────────────────────────────────────────────

async function fetchFromDb(projectId: string): Promise<ProjectConfig | null> {
  try {
    const db = getConfigDb();

    // Fetch project info + plan limits + database credentials
    // Only uses columns that actually exist in the tables
    const [row] = await db`
      SELECT
        p.id as project_id,
        p.organization_id,
        p.jwt_secret,
        p.engine_encryption_key,
        p.api_key,
        p.engine_service_key,
        p.engine_url,
        p.frontend_slug,
        p.name AS project_name,
        COALESCE(NULLIF(TRIM(p.subscription_plan), ''), 'free') AS subscription_plan,
        p.billing_state,
        p.billing_subscription_id,
        p.trial_ends_at,
        p.vertical_slug,
        p.plan_tier,
        p.end_users_limit,
        NULLIF(to_jsonb(p)->>'trial_end_users_limit', '')::int AS trial_end_users_limit,
        dc.connection_uri_encrypted,
        dc.provider as db_provider,
        pc.storage_limit_gb as limit_storage_gb,
        pc.js_code_max_timeout_ms,
        pc.js_code_max_db_calls,
        pc.js_code_max_http_calls,
        pc.js_code_max_storage_calls,
        pc.js_code_max_dypai_calls,
        pc.rate_limit_rps,
        pc.max_concurrency,
        pc.workflow_timeout_seconds,
        pc.plan_priority,
        pc.max_endpoints,
        pc.capacity_weight,
        pc.email_monthly_limit,
        pc.cf_max_invocations_per_month,
        NULLIF(to_jsonb(pc)->>'db_max_rows', '')::int AS db_max_rows,
        NULLIF(to_jsonb(pc)->>'db_statement_timeout_ms', '')::int AS db_statement_timeout_ms,
        pc.ai_managed_enabled,
        pc.ai_monthly_included_usd,
        pc.ai_monthly_hard_limit_usd,
        pc.ai_markup_rate,
        pc.ai_rate_limit_rpm,
        pc.ai_max_output_tokens
      FROM projects p
      LEFT JOIN plan_config pc ON LOWER(pc.plan_name) = LOWER(COALESCE(NULLIF(TRIM(p.subscription_plan), ''), 'free'))
      LEFT JOIN database_credentials dc ON dc.project_id_internal = p.id
      WHERE p.id = ${projectId}
        AND p.is_active = true
    `;

    if (!row) return null;

    const settings = getSettings();

    // Decrypt secrets (same logic as API's build_security_config + build_database_config)
    const jwtSecret = decryptSafe(row.jwt_secret, "jwt_secret");
    const encryptionKey = decryptSafe(row.engine_encryption_key, "engine_encryption_key");
    const serviceKey = decryptSafe(row.engine_service_key, "engine_service_key");
    const projectApiKey = decryptSafe(row.api_key, "api_key");

    // Resolve database URL (same logic as API's build_database_config)
    let databaseUrl = decryptSafe(row.connection_uri_encrypted, "connection_uri_encrypted");
    if (row.db_provider === "internal" && databaseUrl) {
      // Extract DB name from the URI
      try {
        const dbName = new URL(databaseUrl).pathname.replace("/", "");
        const masterPass = getSettings().FREE_MASTER_DB_PASS || "";
        const dbHost = getSettings().FREE_MASTER_DB_HOST || "dypai-postgres-free-rw";
        databaseUrl = `postgresql://postgres:${masterPass}@${dbHost}:5432/${dbName}`;
      } catch {
        // URL parsing failed, use as-is
      }
    }

    const organizationId = row.organization_id ? String(row.organization_id) : "";
    const aiEnabledModels = await fetchEnabledAiModels(db);
    const aiModelAliases = await fetchAiModelAliases(db);
    const customDomains = await fetchActiveCustomDomains(db, projectId);

    return {
      project_id: row.project_id,
      organization_id: organizationId,
      billing_state: row.billing_state ? String(row.billing_state) : null,
      billing_subscription_id: row.billing_subscription_id ? String(row.billing_subscription_id) : null,
      trial_ends_at: row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : null,
      vertical_slug: row.vertical_slug ? String(row.vertical_slug) : null,
      plan_tier: row.plan_tier ? String(row.plan_tier) : null,
      end_users_limit: row.end_users_limit != null ? Number(row.end_users_limit) : null,
      trial_end_users_limit:
        row.trial_end_users_limit != null ? Number(row.trial_end_users_limit) : null,
      database_url: databaseUrl,
      encryption_key: encryptionKey,
      jwt_secret: jwtSecret,
      project_api_key: projectApiKey,
      storage_service_role_key: serviceKey,
      engine_base_url: row.engine_url || "",
      custom_domains: customDomains,
      frontend_slug: row.frontend_slug || "",
      project_name: row.project_name || "",
      limit_storage_gb: row.limit_storage_gb ?? 1.0,
      js_code_max_timeout_ms: row.js_code_max_timeout_ms ?? 5000,
      js_code_max_db_calls: row.js_code_max_db_calls ?? 50,
      js_code_max_http_calls: row.js_code_max_http_calls ?? 10,
      js_code_max_storage_calls: row.js_code_max_storage_calls ?? 20,
      js_code_max_dypai_calls: row.js_code_max_dypai_calls ?? 5,
      db_max_rows: row.db_max_rows ?? null,
      db_statement_timeout_ms: row.db_statement_timeout_ms ?? null,
      // Pool plan controls
      rate_limit_rps: row.rate_limit_rps ?? 10,
      max_concurrency: row.max_concurrency ?? 2,
      workflow_timeout_seconds: row.workflow_timeout_seconds ?? 30,
      plan_priority: row.plan_priority ?? 0,
      max_endpoints: row.max_endpoints ?? 10,
      capacity_weight: row.capacity_weight != null ? Number(row.capacity_weight) : 1,
      subscription_plan: row.subscription_plan || "free",
      email_monthly_limit: row.email_monthly_limit != null ? Number(row.email_monthly_limit) : 0,
      cf_max_invocations_per_month:
        row.cf_max_invocations_per_month != null ? Number(row.cf_max_invocations_per_month) : 0,
      ai_managed_enabled: row.ai_managed_enabled ?? true,
      ai_monthly_included_usd: Number(row.ai_monthly_included_usd ?? 0),
      ai_monthly_hard_limit_usd: Number(row.ai_monthly_hard_limit_usd ?? 0),
      ai_markup_rate: Number(row.ai_markup_rate ?? 0.15),
      ai_rate_limit_rpm: Number(row.ai_rate_limit_rpm ?? 10),
      ai_max_output_tokens: Number(row.ai_max_output_tokens ?? 1024),
      ai_enabled_models: aiEnabledModels,
      ai_model_aliases: aiModelAliases,
      // Worker config
      async_execution_enabled: true,
      sync_response_with_workers: true,
      worker_concurrency: 12,
      // App auth defaults. The actual runtime values are loaded from the
      // project DB's system.auth_config by auth-service.ts.
      allow_public_signup: true,
      require_email_verification: false,
      send_verification_on_signup: false,
      password_min_length: 8,
      session_duration_seconds: 604800,
      auth_redirect_url: "",
      // Email
      email_provider: "resend",
      resend_api_key: "",
      smtp_host: "smtp.resend.com",
      smtp_port: "587",
      smtp_user: "",
      smtp_pass: "",
      smtp_admin_email: "noreply@dypai.ai",
      smtp_sender_name: "DYPAI",
      subject_verification: "Verify your email",
      subject_password_reset: "Reset your password",
      subject_email_change: "Confirm email change",
      subject_magic_link: "Your login link",
      template_verification: undefined,
      template_recovery: undefined,
      template_email_change: undefined,
      template_magic_link: undefined,
    };
  } catch (error) {
    logger.error(`Failed to fetch config for project ${projectId}`, error);
    // null is an authoritative "not found/inactive", not an infrastructure
    // failure. Schedulers must never remove healthy jobs on a cold-cache DB blip.
    throw new Error(`Project configuration temporarily unavailable: ${projectId}`, { cause: error });
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

// Single-flight: collapse concurrent misses for the same project into ONE
// Redis+DB resolution. Without this, a cold start / cache invalidation / traffic
// burst makes N concurrent requests each hit the control-plane DB (2 queries
// apiece) against a small pool — a cache stampede. Callers awaiting the same
// projectId share the in-flight promise.
const inFlightConfig = new Map<string, Promise<ProjectConfig | null>>();

/**
 * Resolve project config with 3-level cache: LRU memory → Redis → DB.
 * Returns null if project not found.
 */
export async function getProjectConfig(projectId: string): Promise<ProjectConfig | null> {
  // Level 1: LRU memory (0.01ms) — fast path, no single-flight overhead.
  const fromLru = lruGet(projectId);
  if (fromLru) return fromLru;

  // Collapse concurrent misses into one resolution.
  const inFlight = inFlightConfig.get(projectId);
  if (inFlight) return inFlight;

  const resolution = (async (): Promise<ProjectConfig | null> => {
    try {
      // Level 2: Redis (1-2ms)
      const fromRedis = await redisGet(projectId);
      if (fromRedis) {
        lruSet(projectId, fromRedis);
        return fromRedis;
      }

      // Level 3: Database (5-10ms)
      const fromDb = await fetchFromDb(projectId);
      if (fromDb) {
        lruSet(projectId, fromDb);
        await redisSet(projectId, fromDb);
        return fromDb;
      }

      return null;
    } finally {
      inFlightConfig.delete(projectId);
    }
  })();

  inFlightConfig.set(projectId, resolution);
  return resolution;
}

/**
 * Invalidate cached config for a project (call when config changes).
 */
export async function invalidateProjectConfig(projectId: string): Promise<void> {
  lruCache.delete(projectId);
  const { redisClient } = await import("./redis");
  const redis = redisClient.getClient();
  if (redis) {
    try { await redis.del(REDIS_PREFIX + projectId); } catch {}
    try {
      await redis.publish(
        REDIS_INVALIDATION_CHANNEL,
        JSON.stringify({ project_id: projectId, ts: Date.now() }),
      );
    } catch {}
  }
}

/**
 * Subscribe each pool pod to config invalidations. The HTTP invalidation route
 * hits one pod via the ClusterIP service; Redis pub/sub fans the local LRU
 * eviction out to the other pool pods immediately.
 */
export async function startProjectConfigInvalidationSubscriber(): Promise<void> {
  if (!isPoolMode() || invalidationSub) return;

  const { redisClient } = await import("./redis");
  const redis = redisClient.getClient();
  if (!redis) return;

  try {
    invalidationSub = redis.duplicate();
    invalidationSub.on("message", (channel: string, payload: string) => {
      if (channel !== REDIS_INVALIDATION_CHANNEL) return;
      try {
        const parsed = JSON.parse(payload) as { project_id?: string };
        if (parsed.project_id) {
          lruCache.delete(parsed.project_id);
        }
      } catch {
        // Ignore malformed invalidation messages.
      }
    });
    invalidationSub.on("error", (error: Error) => {
      logger.warn("[project-config] Redis invalidation subscriber error", error.message);
    });
    await invalidationSub.subscribe(REDIS_INVALIDATION_CHANNEL);
    logger.info("[project-config] Redis invalidation subscriber ready");
  } catch (error) {
    logger.warn("[project-config] Failed to start invalidation subscriber", error);
    try { invalidationSub?.disconnect(); } catch {}
    invalidationSub = null;
  }
}

// isPoolMode() moved to the ./pool-mode leaf and re-exported above (RT-3).

/**
 * Get cache stats for monitoring.
 */
export function getProjectConfigStats() {
  return {
    lruEntries: lruCache.size,
    maxLruEntries: MAX_LRU_ENTRIES,
  };
}
