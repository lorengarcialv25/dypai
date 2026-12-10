import postgres from "postgres";
import { AsyncLocalStorage } from "node:async_hooks";
import { getSettings } from "./config";

const settings = getSettings();

// ─── Global connection (dedicated mode / fallback) ───────────────────────────

const globalSql = postgres(settings.DATABASE_URL || "postgres://postgres:postgres@localhost:5432/postgres", {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
});

// ─── Request-scoped SQL via AsyncLocalStorage ────────────────────────────────
//
// In pool mode, the projectMiddleware sets the project-specific SQL client
// for each request. All existing code that uses `sql` automatically gets
// the correct project DB — zero changes needed in handlers.

export const requestSqlStorage = new AsyncLocalStorage<ReturnType<typeof postgres>>();
export const requestProjectIdStorage = new AsyncLocalStorage<string>();

// Re-export for use by config, security, encryption, etc.
import type { ProjectConfig } from "./project-config";
export const requestConfigStorage = new AsyncLocalStorage<ProjectConfig>();

// Layer 2 ENVIRONMENTS_PLAN.md — draftMode flag for the current request.
// `true` when the request comes via a `dev-<project_id>.*` subdomain → the
// engine resolves endpoints by overlaying `system.config_drafts` on top of
// the live `system.endpoints`. Live tables are NEVER mutated based on this
// flag; it only changes how the engine READS at runtime.
//
// Default `false` (safe). Read with `isDraftMode()` from `core/current-project`.
export const requestDraftModeStorage = new AsyncLocalStorage<boolean>();

/**
 * `sql` is a Proxy that transparently routes to:
 * - The request-scoped project SQL (pool mode) if set via AsyncLocalStorage
 * - The global SQL client (dedicated mode) as fallback
 *
 * All existing code (`sql\`SELECT ...\``, `sql.begin(...)`, etc.) works unchanged.
 */
export const sql = new Proxy(globalSql, {
  apply(_target, thisArg, args) {
    const requestSql = requestSqlStorage.getStore();
    return Reflect.apply(requestSql || globalSql, thisArg, args);
  },
  get(_target, prop, receiver) {
    const requestSql = requestSqlStorage.getStore();
    return Reflect.get(requestSql || globalSql, prop, receiver);
  },
}) as typeof globalSql;

// Cliente separado para métricas si existe una URL específica, si no usamos el principal
export const metricsSql = settings.METRICS_DATABASE_URL
  ? postgres(settings.METRICS_DATABASE_URL, {
      max: 5,
      idle_timeout: 20,
      connect_timeout: 10,
    })
  : globalSql;

export default sql;
