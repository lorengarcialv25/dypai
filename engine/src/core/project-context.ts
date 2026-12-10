/**
 * project-context.ts — Re-establish per-request project context OUTSIDE the HTTP
 * middleware (WebSocket upgrade, WS message handlers, PostgreSQL LISTEN callbacks).
 *
 * The Hono `projectMiddleware` sets up AsyncLocalStorage (projectId + config + sql)
 * for every HTTP request, so `import { sql } from "./db"` and `currentJwtSecret()`
 * transparently target the right project. Code paths that run OUTSIDE a Hono
 * request never inherit that context — in pool mode they silently fall back to the
 * GLOBAL connection and the GLOBAL JWT secret, which is the wrong database and the
 * wrong key.
 *
 * `runWithProjectContext()` resolves the project's config + SQL pool (both cached:
 * LRU in `getProjectConfig`, a connection Map in `getProjectDb`) and runs `fn`
 * inside the same ALS storages the middleware uses. It mirrors
 * `middleware/project.ts` exactly so behavior stays in lock-step.
 */
import { getProjectConfig } from "./project-config";
import { gateOwnershipStorage } from "./gate-context";
import { isPoolMode } from "./pool-mode";
import { getProjectDb } from "./project-db";
import {
  requestProjectIdStorage,
  requestConfigStorage,
  requestSqlStorage,
  requestDraftModeStorage,
} from "./db";

/**
 * Run `fn` with the project's SQL client + config bound via AsyncLocalStorage.
 *
 * - Dedicated mode (or no/unknown project): runs `fn` directly. The global sql
 *   client and global JWT secret are already correct — this matches the
 *   middleware, which also skips the ALS dance in dedicated mode.
 * - Pool mode: resolves config + connection (cached) and nests the 4 ALS storages.
 *   `draftMode` is always `false` — realtime operates on LIVE data; the draft
 *   overlay only applies to endpoint resolution on dev-* subdomains.
 *
 * If the project has no config (unknown/unprovisioned), `fn` runs without context
 * so downstream auth/DB fails naturally (the token won't validate against the
 * global secret, queries won't find a project DB) rather than silently using the
 * wrong project.
 */
export async function runWithProjectContext<T>(
  projectId: string | undefined,
  fn: () => T | Promise<T>,
): Promise<T> {
  if (!isPoolMode() || !projectId || projectId === "unknown") {
    return await fn();
  }

  const config = await getProjectConfig(projectId);
  if (!config) {
    return await fn();
  }

  const projectSql = getProjectDb(projectId, config.database_url, config.organization_id);

  return await gateOwnershipStorage.run(new Set<string>(), () =>
    requestProjectIdStorage.run(projectId, () =>
      requestConfigStorage.run(config, () =>
        requestDraftModeStorage.run(false, () =>
          requestSqlStorage.run(projectSql, () => fn()),
        ),
      ),
    ),
  );
}
