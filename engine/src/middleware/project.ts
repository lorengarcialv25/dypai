import { Context, Next } from "hono";
import { gateOwnershipStorage } from "../core/gate-context";
import { getProjectConfig, isPoolMode, type ProjectConfig } from "../core/project-config";
import { getProjectDb } from "../core/project-db";
import { getSettings } from "../core/config";
import { parseModelAliases } from "../workflow/nodes/ai/managed";
import { createDemandMiddleware } from "./demand-metrics";
import {
  requestSqlStorage,
  requestProjectIdStorage,
  requestConfigStorage,
  requestDraftModeStorage,
} from "../core/db";

// ─── Request-scoped project context ─────────────────────────────────────────

export interface ProjectContext {
  projectId: string;
  config: ProjectConfig;
  /**
   * Layer 2 ENVIRONMENTS_PLAN.md — `true` when the request arrived via a
   * `dev-<project_id>.*` preview subdomain. Engine reads will overlay
   * `system.config_drafts` on top of `system.endpoints`.
   */
  draftMode: boolean;
}

// Hono variable key for the project context
const PROJECT_CTX_KEY = "project" as const;
const measureDemand = createDemandMiddleware();

/**
 * Middleware that resolves project_id and injects ProjectContext into the request.
 *
 * In pool mode:  extracts project_id from subdomain → resolves config + DB
 *                Sets the project-scoped SQL via AsyncLocalStorage so ALL existing
 *                code that uses `import { sql } from "./db"` automatically gets
 *                the correct project database. Zero handler changes needed.
 * In dedicated:  uses env var PROJECT_ID → global sql stays active (backward compatible)
 */
export async function projectMiddleware(c: Context, next: Next) {
  if (!isPoolMode()) {
    // Dedicated mode: global sql is already correct, just set config context.
    // Dedicated engines never serve preview/draft traffic — drafts only make
    // sense in pool mode where dev-<id>.dypai.dev exists.
    const settings = getSettings();
    c.set(PROJECT_CTX_KEY, {
      projectId: settings.PROJECT_ID,
      config: settingsToProjectConfig(settings),
      draftMode: false,
    } satisfies ProjectContext);
    return c.req.path.startsWith("/api/") ? measureDemand(c, next) : next();
  }

  if (
    c.req.path.startsWith("/internal/config/") ||
    c.req.path.startsWith("/internal/cf/") ||
    c.req.path.startsWith("/internal/compute/")
  ) {
    // /internal/cf/* reconstruye su propio ALS desde el token firmado (proyecto en el
    // token, NO por subdominio ni header → evita IDOR). Ver routers/internal-cf-rpc.ts.
    return next();
  }

  // Pool mode: resolve project + draftMode from subdomain
  const resolved = extractProjectId(c);
  if (!resolved) {
    return c.json({ error: "Project not found", detail: "Could not resolve project from request" }, 404);
  }
  const { projectId, draftMode } = resolved;

  const config = await getProjectConfig(projectId);
  if (!config) {
    return c.json({ error: "Project not found", detail: `No config for project ${projectId}` }, 404);
  }

  c.set(PROJECT_CTX_KEY, {
    projectId,
    config,
    draftMode,
  } satisfies ProjectContext);

  // Start measurement after canonical resolution, before pool creation can
  // reject capacity. Internal requests are outside the HTTP demand contract.
  const bindAndRun = async () => {
    // Drafts share the SAME database as live; only the read overlay differs.
    const projectSql = getProjectDb(projectId, config.database_url, config.organization_id);
    // Run the rest of the request with project-scoped SQL + projectId + draftMode
    // via AsyncLocalStorage. This makes `import { sql } from "./db"` return the
    // project's SQL client in all downstream code — handlers, core modules,
    // nodes — without changes. `isDraftMode()` reads draftMode the same way.
    return gateOwnershipStorage.run(new Set<string>(), () =>
      requestProjectIdStorage.run(projectId, () =>
        requestConfigStorage.run(config, () =>
          requestDraftModeStorage.run(draftMode, () =>
            requestSqlStorage.run(projectSql, () => next())
          )
        )
      )
    );
  };
  return c.req.path.startsWith("/api/") ? measureDemand(c, bindAndRun) : bindAndRun();
}

/**
 * Get the project context from a request (set by projectMiddleware).
 */
export function getProject(c: Context): ProjectContext {
  const ctx = c.get(PROJECT_CTX_KEY) as ProjectContext | undefined;
  if (!ctx) throw new Error("projectMiddleware not applied");
  return ctx;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Extract project_id (and Layer 2 draftMode flag) from the request subdomain.
 *
 * - "abc-123.dypai.dev"      → { projectId: "abc-123", draftMode: false }
 * - "dev-abc-123.dypai.dev"  → { projectId: "abc-123", draftMode: true  }
 * - "abc-123.localhost:8000" → { projectId: "abc-123", draftMode: false }
 *
 * The `dev-` prefix is the engine-side preview entry point. CF/Nginx route
 * `dev-*.dypai.dev` to this same service; this middleware then strips the
 * prefix to look up the same project config but flips the draftMode flag so
 * `system.config_drafts` overlays kick in. There is no separate "dev project".
 *
 * Header override `X-Project-ID` is honored only on internal routes or local
 * development (localhost). For drafts there's also `X-Draft-Mode: 1` which
 * is honored ONLY on those same trusted contexts — production traffic must
 * use the subdomain to be safe.
 */
function extractProjectId(c: Context): { projectId: string; draftMode: boolean } | null {
  const host = c.req.header("host") || "";
  const path = c.req.path;
  const hostWithoutPort = host.split(":")[0].toLowerCase();

  // Header override is only allowed on trusted internal routes or localhost-based development.
  const isInternalRoute = path.startsWith("/internal/");
  const isLocalDevelopmentHost = hostWithoutPort === "localhost" || hostWithoutPort === "127.0.0.1";
  const isTrustedContext = isInternalRoute || isLocalDevelopmentHost;

  const headerProjectId = c.req.header("X-Project-ID");
  if (headerProjectId && isTrustedContext) {
    const headerDraftMode = (c.req.header("X-Draft-Mode") || "").toLowerCase();
    return {
      projectId: stripDevPrefix(headerProjectId).projectId,
      draftMode:
        stripDevPrefix(headerProjectId).draftMode ||
        headerDraftMode === "1" ||
        headerDraftMode === "true",
    };
  }

  // Subdomain: {project_id}.dypai.dev or dev-{project_id}.dypai.dev
  // Also supports {project_id}.localhost:PORT (dev) and dev-{project_id}.localhost:PORT.
  const parts = hostWithoutPort.split(".");

  let firstLabel: string | null = null;
  if (parts.length >= 3) {
    firstLabel = parts[0];
  } else if (parts.length === 2 && parts[1] === "localhost") {
    firstLabel = parts[0];
  }

  if (!firstLabel) return null;
  return stripDevPrefix(firstLabel);
}

/**
 * Strip the optional `dev-` prefix from the first DNS label. Project IDs are
 * UUIDs (no leading "dev-"), so the prefix is unambiguous.
 *
 * Exported for unit tests.
 */
export function stripDevPrefix(label: string): { projectId: string; draftMode: boolean } {
  if (label.toLowerCase().startsWith("dev-")) {
    return { projectId: label.slice(4), draftMode: true };
  }
  return { projectId: label, draftMode: false };
}

/**
 * Pure helper exposed for unit tests: parse `host` (no port) into project +
 * draftMode without needing a Hono Context. Mirrors the subdomain parsing
 * inside `extractProjectId` (which additionally handles X-Project-ID
 * header overrides on trusted contexts).
 */
export function parseProjectFromHost(host: string): { projectId: string; draftMode: boolean } | null {
  const hostWithoutPort = host.split(":")[0].toLowerCase();
  const parts = hostWithoutPort.split(".");
  let firstLabel: string | null = null;
  if (parts.length >= 3) {
    firstLabel = parts[0];
  } else if (parts.length === 2 && parts[1] === "localhost") {
    firstLabel = parts[0];
  }
  if (!firstLabel) return null;
  return stripDevPrefix(firstLabel);
}

/**
 * Convert global env settings to a ProjectConfig for dedicated mode compatibility.
 */
function settingsToProjectConfig(settings: ReturnType<typeof getSettings>): ProjectConfig {
  return {
    project_id: settings.PROJECT_ID,
    organization_id: "",
    // Dedicated engines are single-tenant: give them a Medium-class Compute budget.
    capacity_weight: 20,
    database_url: settings.DATABASE_URL || "",
    encryption_key: settings.ENCRYPTION_KEY || "",
    jwt_secret: settings.GOTRUE_JWT_SECRET || settings.JWT_SECRET || settings.SECRET_KEY || "",
    project_api_key: settings.PROJECT_API_KEY || "",
    storage_service_role_key: settings.STORAGE_SERVICE_ROLE_KEY || "",
    engine_base_url: settings.ENGINE_BASE_URL || "",
    frontend_slug: "",
    project_name: "",
    limit_storage_gb: settings.LIMIT_STORAGE_GB,
    js_code_max_timeout_ms: settings.JS_CODE_MAX_TIMEOUT_MS,
    js_code_max_db_calls: settings.JS_CODE_MAX_DB_CALLS,
    js_code_max_http_calls: settings.JS_CODE_MAX_HTTP_CALLS,
    js_code_max_storage_calls: settings.JS_CODE_MAX_STORAGE_CALLS,
    js_code_max_dypai_calls: settings.JS_CODE_MAX_DYPAI_CALLS,
    // Pool plan controls (dedicated mode: permissive defaults)
    rate_limit_rps: 1000,
    max_concurrency: 20,
    workflow_timeout_seconds: settings.WORKFLOW_GLOBAL_TIMEOUT_SECONDS,
    plan_priority: 2,
    max_endpoints: 10000,
    subscription_plan: "starter",
    email_monthly_limit: 0, // dedicated mode: unlimited managed email
    ai_managed_enabled: settings.AI_MANAGED_ENABLED,
    ai_monthly_included_usd: settings.AI_MONTHLY_INCLUDED_USD,
    ai_monthly_hard_limit_usd: settings.AI_MONTHLY_HARD_LIMIT_USD,
    ai_markup_rate: settings.AI_MARKUP_RATE,
    ai_rate_limit_rpm: settings.AI_RATE_LIMIT_RPM,
    ai_max_output_tokens: settings.AI_MAX_OUTPUT_TOKENS,
    ai_enabled_models: settings.AI_ALLOWED_MODELS
      .split(",")
      .map((model: string) => model.trim())
      .filter(Boolean),
    ai_model_aliases: parseModelAliases(settings.AI_MODEL_ALIASES),
    // Worker config
    async_execution_enabled: settings.ASYNC_EXECUTION_ENABLED,
    sync_response_with_workers: settings.SYNC_RESPONSE_WITH_WORKERS,
    worker_concurrency: settings.WORKER_CONCURRENCY,
    allow_public_signup: true,
    require_email_verification: false,
    send_verification_on_signup: false,
    password_min_length: 8,
    session_duration_seconds: 604800,
    auth_redirect_url: settings.AUTH_REDIRECT_URL,
    email_provider: "resend",
    resend_api_key: settings.RESEND_API_KEY || "",
    smtp_host: settings.GOTRUE_SMTP_HOST,
    smtp_port: settings.GOTRUE_SMTP_PORT,
    smtp_user: settings.GOTRUE_SMTP_USER,
    smtp_pass: settings.GOTRUE_SMTP_PASS,
    smtp_admin_email: settings.GOTRUE_SMTP_ADMIN_EMAIL,
    smtp_sender_name: settings.GOTRUE_SMTP_SENDER_NAME,
    subject_verification: "Verify your email",
    subject_password_reset: "Reset your password",
    subject_email_change: "Confirm email change",
    subject_magic_link: "Your login link",
  };
}
