import type { ProjectConfig } from "./project-config";

/**
 * Billing states that keep the app shell and authentication online while
 * business functionality is paused. Hard-unpublished states continue to use
 * projects.is_active=false and never reach the engine at all.
 */
const SOFT_LOCKED_BILLING_STATES = new Set(["trial_expired"]);

function matchesRoute(path: string, route: string): boolean {
  return path === route || path.startsWith(`${route}/`);
}

export function isProjectBillingSoftLocked(
  config: Pick<ProjectConfig, "billing_state" | "vertical_slug">,
): boolean {
  if (!config.vertical_slug) return false;
  return SOFT_LOCKED_BILLING_STATES.has(
    String(config.billing_state || "").trim().toLowerCase(),
  );
}

/**
 * Minimum lane needed to sign in and reach the owner paywall. Branding is
 * deliberately readable so the login/paywall still looks like the coach's app.
 */
export function isSoftLockExemptRequest(path: string, method: string): boolean {
  const normalizedPath = String(path || "").replace(/\/+$/, "") || "/";
  const normalizedMethod = String(method || "GET").toUpperCase();

  if (normalizedMethod === "OPTIONS") return true;
  if (normalizedPath === "/api/health") return true;
  if (
    [
      "/api/v0/auth/get-session",
      "/api/v0/auth/token",
      "/api/v0/auth/jwks",
      "/api/v0/auth/sign-in",
      "/api/v0/auth/sign-out",
      "/api/v0/auth/request-password-reset",
      "/api/v0/auth/forgot-password",
      "/api/v0/auth/reset-password",
      "/api/v0/auth/magic-link",
      "/api/v0/auth/verify-email",
      "/api/v0/auth/two-factor/verify-totp",
      "/api/v0/auth/two-factor/verify",
      "/api/v0/auth/callback",
    ].some((route) => matchesRoute(normalizedPath, route))
  ) return true;
  if (matchesRoute(normalizedPath, "/api/v0/_platform")) return true;
  return normalizedMethod === "GET" && normalizedPath === "/api/v0/get-app-settings";
}
