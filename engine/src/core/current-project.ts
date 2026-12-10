/**
 * current-project.ts — Transparent per-request project context via AsyncLocalStorage.
 *
 * All functions read from AsyncLocalStorage first (pool mode), fallback to global
 * env var settings (dedicated mode). Zero changes needed in consuming code.
 *
 * Usage:
 *   import { currentProjectId, currentJwtSecret, currentEncryptionKey } from "./current-project";
 *
 *   const secret = currentJwtSecret();   // Returns project's secret in pool mode, global in dedicated
 *   const projId = currentProjectId();   // Returns project ID from request context
 */

import { requestProjectIdStorage, requestConfigStorage, requestDraftModeStorage } from "./db";
import { getSettings } from "./config";

const settings = getSettings();

/** Current project ID (from request context or env var) */
export function currentProjectId(): string {
  return requestProjectIdStorage.getStore() || settings.PROJECT_ID;
}

/** Current JWT secret for token validation */
export function currentJwtSecret(): string {
  const config = requestConfigStorage.getStore();
  return config?.jwt_secret || settings.GOTRUE_JWT_SECRET || settings.JWT_SECRET || settings.SECRET_KEY || "";
}

/**
 * The project's own JWT secret, with no process-wide fallback.
 *
 * `currentJwtSecret()` falls back to the global settings on purpose: a
 * dedicated engine serves one tenant and has no per-request project config, so
 * there the process secret IS the project secret. Service-role authority must
 * not inherit that fallback, because in pool mode the same process serves every
 * tenant — a process-wide secret would be a master key over all of them.
 *
 * Returns "" when no project is resolved, so callers fail closed.
 */
export function currentProjectJwtSecret(): string {
  return requestConfigStorage.getStore()?.jwt_secret || "";
}

/** Current encryption key for credential decryption */
export function currentEncryptionKey(): string {
  const config = requestConfigStorage.getStore();
  return config?.encryption_key || settings.ENCRYPTION_KEY || "";
}

/** Current project API key for X-API-KEY auth */
export function currentProjectApiKey(): string {
  const config = requestConfigStorage.getStore();
  return config?.project_api_key || settings.PROJECT_API_KEY || "";
}

/** Current storage service role key */
export function currentStorageServiceRoleKey(): string {
  const config = requestConfigStorage.getStore();
  return config?.storage_service_role_key || settings.STORAGE_SERVICE_ROLE_KEY || "";
}

/** Current engine base URL */
export function currentEngineBaseUrl(): string {
  const config = requestConfigStorage.getStore();
  return config?.engine_base_url || settings.ENGINE_BASE_URL || "";
}

/**
 * Layer 2 ENVIRONMENTS_PLAN.md — `true` when the current request comes via a
 * `dev-<project_id>.*` preview subdomain. The engine reads endpoints by
 * overlaying `system.config_drafts` on top of `system.endpoints`.
 *
 * Defaults to `false` (live/production mode). Live tables are NEVER mutated
 * based on this flag — it only changes how the engine RESOLVES endpoints at
 * runtime, plus picks a separate cache namespace so live and draft don't
 * pollute each other.
 */
export function isDraftMode(): boolean {
  return requestDraftModeStorage.getStore() === true;
}
