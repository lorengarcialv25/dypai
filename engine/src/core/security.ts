/**
 * security.ts — Token verification for DYPAI Engine.
 *
 * User tokens: Verified via JWKS (asymmetric, EdDSA) from better-auth's JWT plugin.
 * Service tokens: Signed/verified with HS256 (internal use only — admin API, service_role).
 *
 * @see https://www.better-auth.com/docs/plugins/jwt
 */

import jwt from "jsonwebtoken";
import { createHash, timingSafeEqual } from "node:crypto";
import { jwtVerify, createLocalJWKSet } from "jose";
import { getSettings } from "./config";
import { currentJwtSecret, currentProjectJwtSecret, currentProjectId } from "./current-project";
import { isPoolMode } from "./pool-mode";
import { currentAIBillingOrigin } from "./ai-billing-origin";

const settings = getSettings();

/**
 * Constant-time string comparison via SHA-256 digests. Avoids leaking secret
 * length or the position of the first differing byte through timing. Returns
 * false for non-string inputs.
 */
export const timingSafeEqualStr = (a: unknown, b: unknown): boolean => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ah = createHash("sha256").update(a).digest();
  const bh = createHash("sha256").update(b).digest();
  return timingSafeEqual(ah, bh);
};

// ─── Service-role secrets (HS256, internal only) ────────────────────────────

const SERVICE_ROLE_SECRETS = [
  settings.GOTRUE_JWT_SECRET,
  settings.JWT_SECRET,
  settings.SECRET_KEY,
].filter(Boolean) as string[];

/**
 * Which secret may prove service-role, as a pure rule.
 *
 * Pool mode is a multi-tenant trust boundary: authority must come from the
 * project resolved for THIS request and from nowhere else. A process-wide
 * fallback there is a master key — one token accepted on every tenant's
 * subdomain — so pool mode returns the project secret alone and lets an absent
 * one fail closed. A dedicated engine serves exactly one tenant, so its process
 * secret IS that project's secret and the fallback is correct.
 *
 * Exported so the rule can be tested without ambient project state: `isPoolMode()`
 * reads PROJECT_ID, which differs between a developer's .env and CI.
 */
export function resolveServiceRoleSecret(
  poolMode: boolean,
  projectSecret: string,
  processSecret: string,
): string {
  return poolMode ? projectSecret : (projectSecret || processSecret);
}

function getServiceRoleSecret(): string {
  const poolMode = isPoolMode();
  return resolveServiceRoleSecret(
    poolMode,
    poolMode ? currentProjectJwtSecret() : currentJwtSecret(),
    SERVICE_ROLE_SECRETS[0] || "",
  );
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface TokenPayload {
  sub: string;
  email?: string;
  role?: string;
  app_metadata?: Record<string, any>;
  user_metadata?: Record<string, any>;
  [key: string]: any;
}

// ─── JWKS cache ─────────────────────────────────────────────────────────────

interface CachedJwks {
  keyset: ReturnType<typeof createLocalJWKSet>;
  expiresAt: number;
}

const jwksCache = new Map<string, CachedJwks>();
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min
const jwksFetchLocks = new Map<string, Promise<CachedJwks>>();

async function getProjectJwks(projectId: string): Promise<CachedJwks["keyset"]> {
  const cached = jwksCache.get(projectId);
  if (cached && cached.expiresAt > Date.now()) return cached.keyset;

  const pending = jwksFetchLocks.get(projectId);
  if (pending) return (await pending).keyset;

  const promise = (async () => {
    const { getAuthInstance, AUTH_BASE_PATH } = await import("./auth-service");
    const auth = await getAuthInstance();

    // JWKS lives at better-auth's basePath (now /api/v0/auth, not the old /auth).
    // Hardcoding /auth/jwks here 404s → every JWT fails to verify → all apps lose auth.
    const jwksReq = new Request(`http://internal${AUTH_BASE_PATH}/jwks`, { method: "GET" });
    const jwksRes = await auth.handler(jwksReq);

    if (!jwksRes.ok) {
      throw new Error(`JWKS fetch failed (${jwksRes.status}). Run migrations to create the jwks table.`);
    }

    const jwksData = await jwksRes.json() as { keys: any[] };
    const keyset = createLocalJWKSet(jwksData);
    const entry: CachedJwks = { keyset, expiresAt: Date.now() + JWKS_CACHE_TTL_MS };
    jwksCache.set(projectId, entry);
    return entry;
  })();

  jwksFetchLocks.set(projectId, promise);
  try {
    return (await promise).keyset;
  } finally {
    jwksFetchLocks.delete(projectId);
  }
}

/** Invalidate cached JWKS (e.g. after key rotation) */
export function invalidateJwksCache(projectId?: string) {
  if (projectId) jwksCache.delete(projectId);
  else jwksCache.clear();
}

// ─── Banned users cache (JWT enforcement) ───────────────────────────────────

interface CachedBannedIds {
  ids: Set<string>;
  expiresAt: number;
}

const bannedCache = new Map<string, CachedBannedIds>();
const BANNED_CACHE_TTL_MS = 60 * 1000;

/** Invalidate cached banned-user set (call after ban/unban). */
export function invalidateBannedCache(projectId?: string) {
  if (projectId) bannedCache.delete(projectId);
  else bannedCache.clear();
}

async function getBannedUserIds(projectId: string): Promise<Set<string>> {
  const cached = bannedCache.get(projectId);
  if (cached && cached.expiresAt > Date.now()) return cached.ids;

  const { sql } = await import("./db");
  try {
    const rows = await sql`
      SELECT id FROM auth."user"
      WHERE banned = TRUE
        AND ("banExpires" IS NULL OR "banExpires" > NOW())
    `;
    const ids = new Set(rows.map((row: { id: string }) => String(row.id)));
    bannedCache.set(projectId, { ids, expiresAt: Date.now() + BANNED_CACHE_TTL_MS });
    return ids;
  } catch (error: any) {
    if (error?.code === "42703") {
      const empty = new Set<string>();
      bannedCache.set(projectId, { ids: empty, expiresAt: Date.now() + BANNED_CACHE_TTL_MS });
      return empty;
    }
    throw error;
  }
}

// ─── Token verification ─────────────────────────────────────────────────────

/**
 * Verify a user JWT via JWKS (asymmetric).
 * Tokens are issued by better-auth's JWT plugin and signed with EdDSA.
 */
export const decodeToken = async (token: string): Promise<TokenPayload> => {
  const projectId = currentProjectId();

  if (!projectId) {
    throw new Error("No project context for token verification");
  }

  const jwks = await getProjectJwks(projectId);
  const { payload } = await jwtVerify(token, jwks, {
    issuer: "dypai-auth",
    audience: "authenticated",
  });

  const bannedIds = await getBannedUserIds(projectId);
  if (payload.sub && bannedIds.has(String(payload.sub))) {
    throw new Error("User is banned");
  }

  return payload as unknown as TokenPayload;
};

export const validateToken = async (authHeader: string | undefined): Promise<TokenPayload> => {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new Error("Falta token de autorización o formato inválido");
  }

  const token = authHeader.split(" ")[1];
  return decodeToken(token);
};

// ─── Service-role tokens (HS256, internal) ──────────────────────────────────

export const createServiceRoleToken = (): string => {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      role: "service_role",
      iss: "dypai-auth",
      iat: now,
      exp: now + 3600,
      aud: "authenticated",
      admin: true,
      ai_billing_origin: currentAIBillingOrigin(),
    },
    getServiceRoleSecret(),
    { algorithm: "HS256" },
  );
};

// ─── CF Functions RPC tokens (edge worker → /internal/cf/rpc) ────────────────
// El edge worker NO puede mandar X-Project-ID (sería IDOR): el projectId viaja DENTRO
// del token firmado. Como el secreto se resuelve por proyecto, en el verify hay que
// decodificar primero (sin verificar) para leer el projectId, cargar su config, y
// verificar con config.jwt_secret.

/** Mintea un token RPC. Llamar DENTRO del ALS del proyecto (getServiceRoleSecret() = secreto del proyecto). */
export const createCfRpcToken = (
  projectId: string,
  extra?: {
    depth?: number;
    workflowStack?: string[];
    ttlSeconds?: number;
    userId?: string;
    userRole?: string;
    userEmail?: string;
  },
): string => {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      role: "service_role",
      iss: "dypai-auth",
      aud: "authenticated",
      iat: now,
      exp: now + (extra?.ttlSeconds ?? 3600),
      admin: true,
      cf_rpc: true,
      ai_billing_origin: currentAIBillingOrigin(),
      projectId,
      depth: extra?.depth ?? 0,
      workflowStack: extra?.workflowStack ?? [],
      userId: extra?.userId,
      userRole: extra?.userRole,
      userEmail: extra?.userEmail,
    },
    getServiceRoleSecret(),
    { algorithm: "HS256" },
  );
};

/** Decodifica SIN verificar, solo para leer el projectId y elegir el secreto correcto. */
export const peekCfRpcProjectId = (token: string): string | null => {
  try {
    const decoded = jwt.decode(token) as any;
    return decoded?.projectId || null;
  } catch {
    return null;
  }
};

/** Verifica firma + claims con el secreto del proyecto. Lanza si no es válido. */
export const verifyCfRpcToken = (token: string, secret: string): any => {
  const payload = jwt.verify(token, secret, { algorithms: ["HS256"] }) as any;
  if (payload.role !== "service_role" || payload.cf_rpc !== true || !payload.projectId) {
    throw new Error("Invalid CF RPC token claims");
  }
  return payload;
};

export const verifyServiceRoleClaims = (authHeader: string | undefined): TokenPayload | null => {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.split(" ")[1];

  // A static process-wide key used to be accepted here, ahead of any project
  // scoping. It short-circuited with `return true`, so presenting it did not
  // grant access and then check the project — it replaced the project check
  // entirely, on every tenant this process serves. Service-role is proven only
  // by a token signed with the project's own secret.
  const secret = getServiceRoleSecret();
  if (!secret) return null;

  try {
    const payload = jwt.verify(token, secret, { algorithms: ["HS256"] }) as any;
    return payload.role === "service_role" ? payload : null;
  } catch {
    return null;
  }
};

export const isServiceRoleToken = (authHeader: string | undefined): boolean =>
  verifyServiceRoleClaims(authHeader) !== null;

export const requireServiceRole = (authHeader: string | undefined): TokenPayload => {
  if (isServiceRoleToken(authHeader)) {
    return {
      sub: "00000000-0000-0000-0000-000000000000",
      role: "service_role",
      app_metadata: { role: "admin" },
      email: "system@dypai.app",
      is_service_role: true,
    };
  }
  throw new Error("Este endpoint requiere token service_role.");
};

// ─── Header filtering ───────────────────────────────────────────────────────

const SAFE_TRIGGER_HEADERS = new Set([
  "accept-language",
  "content-type",
  "host",
  "origin",
  "referer",
  "traceparent",
  "tracestate",
  "user-agent",
  "x-correlation-id",
  "x-request-id",
]);

const SENSITIVE_HEADER_PATTERNS = [
  "authorization",
  "api-key",
  "cookie",
  "secret",
  "signature",
  "token",
];

export const filterSafeTriggerHeaders = (
  headers: Record<string, string | undefined>,
): Record<string, string> => {
  const safeHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (!value) continue;
    const k = key.toLowerCase();
    if (SENSITIVE_HEADER_PATTERNS.some((p) => k.includes(p))) continue;
    if (!SAFE_TRIGGER_HEADERS.has(k)) continue;
    safeHeaders[k] = value;
  }
  return safeHeaders;
};
