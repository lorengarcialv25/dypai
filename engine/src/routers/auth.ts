/**
 * auth.ts — Auth router.
 *
 * All auth requests are delegated to better-auth via handleAuthRequest().
 * The JWT plugin adds a JWT to sign-in/get-session responses for API calls.
 *
 * Routes handled by better-auth:
 *   POST /sign-in/email, /sign-up/email, /sign-out
 *   POST /request-password-reset, /reset-password
 *   POST /magic-link/send, GET /magic-link/verify
 *   GET  /signup-link/validate
 *   GET  /get-session, /token (JWT plugin), /jwks (JWT plugin)
 *   POST /two-factor/enable, /two-factor/verify-totp, /two-factor/disable
 *   POST /organization/create, /organization/invite-member
 *   GET  /organization/list
 */

import { Hono } from "hono";
import { AUTH_BASE_PATH, handleAuthRequest } from "../core/auth-service";
import { isPoolMode } from "../core/project-config";
import { checkScopedRateLimit, type RateLimitResult } from "../middleware/pool-gate";
import { getProject } from "../middleware/project";
import { logger } from "../core/logger";
import {
  countVerticalEndUsers,
  effectiveVerticalEndUserLimit,
  verticalEndUserSource,
} from "../core/vertical-end-users";

const auth = new Hono();

const MINUTE_MS = 60 * 1000;
const FIFTEEN_MINUTES_MS = 15 * MINUTE_MS;

interface AuthLimit {
  scope: string;
  key: string;
  limit: number;
  windowMs: number;
}

function clientIp(c: any): string {
  const forwarded = c.req.header("x-forwarded-for");
  return (
    c.req.header("cf-connecting-ip") ||
    (forwarded ? forwarded.split(",")[0].trim() : "") ||
    c.req.header("x-real-ip") ||
    "unknown"
  );
}

function authAction(pathname: string): string {
  const marker = AUTH_BASE_PATH;
  const idx = pathname.indexOf(marker);
  return idx >= 0 ? pathname.slice(idx + marker.length) || "/" : pathname;
}

async function requestEmail(request: Request): Promise<string | null> {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) return null;

  const body = await request.clone().json().catch(() => null) as any;
  const email = body?.email || body?.user?.email || body?.identifier;
  return typeof email === "string" && email.includes("@")
    ? email.trim().toLowerCase()
    : null;
}

function mostRestrictive(a: RateLimitResult, b: RateLimitResult): RateLimitResult {
  if (!a.allowed) return a;
  if (!b.allowed) return b;
  return a.remaining <= b.remaining ? a : b;
}

async function enforceAuthRateLimit(c: any): Promise<Response | null> {
  if (!isPoolMode()) return null;

  const { projectId } = getProject(c);
  const method = c.req.method.toUpperCase();
  const action = authAction(new URL(c.req.url).pathname);
  const ip = clientIp(c);
  const email = method === "POST" ? await requestEmail(c.req.raw) : null;

  const baseKey = `${projectId}:ip:${ip}`;
  const limits: AuthLimit[] = [];

  if (method === "GET") {
    limits.push({ scope: "auth:get", key: baseKey, limit: 120, windowMs: MINUTE_MS });
  } else if (action.startsWith("/sign-in")) {
    limits.push({ scope: "auth:signin:ip", key: baseKey, limit: 20, windowMs: MINUTE_MS });
    if (email) limits.push({ scope: "auth:signin:email", key: `${projectId}:email:${email}`, limit: 8, windowMs: MINUTE_MS });
  } else if (action.startsWith("/sign-up")) {
    limits.push({ scope: "auth:signup:ip", key: baseKey, limit: 10, windowMs: MINUTE_MS });
    if (email) limits.push({ scope: "auth:signup:email", key: `${projectId}:email:${email}`, limit: 6, windowMs: MINUTE_MS });
  } else if (action.startsWith("/request-password-reset") || action.startsWith("/forgot-password")) {
    limits.push({ scope: "auth:password-reset:ip", key: baseKey, limit: 5, windowMs: FIFTEEN_MINUTES_MS });
    if (email) limits.push({ scope: "auth:password-reset:email", key: `${projectId}:email:${email}`, limit: 5, windowMs: FIFTEEN_MINUTES_MS });
  } else if (action.startsWith("/reset-password") || action.startsWith("/magic-link/send")) {
    limits.push({ scope: "auth:sensitive:ip", key: baseKey, limit: 10, windowMs: FIFTEEN_MINUTES_MS });
    if (email) limits.push({ scope: "auth:sensitive:email", key: `${projectId}:email:${email}`, limit: 5, windowMs: FIFTEEN_MINUTES_MS });
  } else {
    limits.push({ scope: "auth:write", key: baseKey, limit: 60, windowMs: MINUTE_MS });
  }

  let selected: RateLimitResult | null = null;
  for (const limit of limits) {
    const result = await checkScopedRateLimit(limit.scope, limit.key, limit.limit, limit.windowMs);
    selected = selected ? mostRestrictive(selected, result) : result;
    if (!result.allowed) break;
  }

  if (!selected || selected.allowed) return null;

  c.header("Retry-After", String(selected.retryAfterSeconds));
  c.header("X-RateLimit-Limit", String(selected.limit));
  c.header("X-RateLimit-Remaining", "0");

  if (selected.unavailable) {
    return c.json({ error: "Auth rate limit temporarily unavailable" }, 503);
  }
  return c.json({ error: "Too many auth requests", retry_after: selected.retryAfterSeconds }, 429);
}

/** Sombra→enforce del cap de usuarios finales en verticales (flip = env). */
function endUserCapEnforce(): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(process.env.VERTICAL_ENDUSER_CAP_ENFORCE || "").trim().toLowerCase(),
  );
}

/**
 * Verticales (dytrainer…): el plan del coach incluye "hasta N clientes" →
 * al tope, el alta de nuevos usuarios finales se rechaza con un mensaje
 * claro (el coach amplía plan desde Mi cuenta; NUNCA auto-cobramos).
 * Fail-open: si el conteo falla, el signup pasa — el cap jamás puede
 * romper el alta de una app sana. Con el flag OFF solo loguea (sombra).
 */
async function enforceEndUserCap(c: any): Promise<Response | null> {
  const { projectId, config } = getProject(c);
  const effectiveLimit = effectiveVerticalEndUserLimit(config);
  if (!config.vertical_slug || effectiveLimit == null) return null;
  // Dytrainer sells active client records, not auth accounts. A login may be
  // linked to an already-counted client, and coaches/admins never consume a
  // client seat. Its atomic clients_data trigger is therefore authoritative.
  if (verticalEndUserSource(config.vertical_slug) === "dytrainer_active_clients") {
    return null;
  }
  try {
    const count = await countVerticalEndUsers(config.vertical_slug);
    if (count < effectiveLimit) return null;
    if (!endUserCapEnforce()) {
      logger.info("[auth] end-user cap WOULD block sign-up (shadow)", {
        projectId, vertical: config.vertical_slug, count, limit: effectiveLimit,
      });
      return null;
    }
    logger.info("[auth] end-user cap blocked sign-up", {
      projectId, vertical: config.vertical_slug, count, limit: effectiveLimit,
    });
    return c.json(
      {
        error: "Esta aplicación ha alcanzado su límite de usuarios. Contacta con el administrador para ampliarlo.",
        code: "USER_LIMIT_REACHED",
      },
      403,
    );
  } catch (err) {
    logger.warn("[auth] end-user cap check failed (fail-open)", { projectId, error: String(err) });
    return null;
  }
}

// All auth routes → better-auth (pool + dedicated mode)
auth.all("/*", async (c) => {
  const limited = await enforceAuthRateLimit(c);
  if (limited) return limited;
  const action = authAction(new URL(c.req.url).pathname);
  if (c.req.method.toUpperCase() === "POST" && action.startsWith("/sign-up")) {
    const capped = await enforceEndUserCap(c);
    if (capped) return capped;
  }
  return handleAuthRequest(c.req.raw);
});

export default auth;
