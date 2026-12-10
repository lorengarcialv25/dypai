import postgres, { Sql } from "postgres";
import { logger } from "./logger";
import { projectDemandMetrics, type SqlMetricsBucket } from "./sql-metrics";
import { getSettings } from "./config";
import { admitSql, SqlAdmission, DatabasePoolTimeoutError } from "./sql-admission";

// ─── Connection Pool Manager ─────────────────────────────────────────────────
//
// Manages one postgres.js connection pool per project.
// Pools are created on first request and evicted after idle timeout.
// This replaces the single global `sql` export for pool mode.

const settings = getSettings();
// Per-pod connection ceiling against the project DBs = MAX_POOLS × POOL_MAX.
// Both are env-tunable so you can right-size against the backend's
// max_connections without a code change (see config.ts).
const MAX_POOLS = settings.PROJECT_DB_MAX_POOLS;
const POOL_MAX = settings.PROJECT_DB_POOL_MAX;
const POOL_IDLE_EVICTION_MS = 10 * 60 * 1000; // 10 minutes without use → close pool

// Optional transaction-mode pgbouncer routing for the free Postgres (opt-in via
// FREE_DB_POOLER_HOST). Only the per-project QUERY pools are rerouted; the host
// is swapped only when it matches the direct free RW service, so external /
// dedicated DBs are untouched. We replace just the `@host:` authority segment
// (no URL round-trip) to avoid re-encoding the password.
const FREE_DB_DIRECT_HOST = settings.FREE_MASTER_DB_HOST;
const FREE_DB_POOLER_HOST = settings.FREE_DB_POOLER_HOST;

export type ProjectPoolOptions = {
  max: number;
  idle_timeout: number;
  connect_timeout: number;
  prepare?: boolean;
};

/**
 * Build the postgres.js options for a per-project pool.
 *
 * IMPORTANT — do NOT add `connection: { statement_timeout: ... }` here. That
 * sends statement_timeout as a Postgres *startup parameter*, which pgbouncer in
 * transaction-pooling mode rejects with `08P01 unsupported startup parameter:
 * statement_timeout`, so the pool fails to open and every project DB request
 * 500s. The per-statement cap belongs at the ROLE level instead — pooling-safe:
 *   ALTER ROLE <app_role> SET statement_timeout = '30s';
 * (or `SET LOCAL` inside a transaction for a specific query). See PROJECT_DB_
 * STATEMENT_TIMEOUT_MS in config.ts.
 */
export function buildProjectPoolOptions(
  routed: { transactionPooled: boolean },
): ProjectPoolOptions {
  return {
    max: POOL_MAX,       // Small pools since we have many projects (env-tunable)
    idle_timeout: 30,    // Close idle connections faster
    connect_timeout: 10,
    // Transaction-mode pgbouncer can't keep server-side prepared statements
    // pinned to a client, so disable them when routed through the pooler.
    ...(routed.transactionPooled ? { prepare: false } : {}),
  };
}

function routeThroughPooler(databaseUrl: string): { url: string; transactionPooled: boolean } {
  if (!FREE_DB_POOLER_HOST) return { url: databaseUrl, transactionPooled: false };
  const needle = `@${FREE_DB_DIRECT_HOST}:`;
  if (databaseUrl.includes(needle)) {
    return {
      url: databaseUrl.replace(needle, `@${FREE_DB_POOLER_HOST}:`),
      transactionPooled: true,
    };
  }
  return { url: databaseUrl, transactionPooled: false };
}

interface PoolEntry {
  sql: Sql;
  lastUsedAt: number;
  admission: SqlAdmission;
  metrics: SqlMetricsBucket;
  raw: Sql;
  closing?: Promise<void>;
}

const pools = new Map<string, PoolEntry>();
const sqlMetrics = projectDemandMetrics;

/**
 * Get or create a postgres.js connection pool for a project.
 */
export function getProjectDb(projectId: string, databaseUrl: string, organizationId?: string): Sql {
  const existing = pools.get(projectId);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return existing.sql;
  }

  const metrics = sqlMetrics.forProject(projectId, organizationId);

  // Evict oldest pool if at capacity
  if (pools.size >= MAX_POOLS) {
    if (!evictOldest()) {
      metrics.errors.pool_capacity++;
      throw new DatabasePoolTimeoutError("All project database pools are busy");
    }
  }

  const routed = routeThroughPooler(databaseUrl);
  const pool = postgres(routed.url, buildProjectPoolOptions(routed));

  const entry: PoolEntry = { sql: pool, raw: pool, metrics, lastUsedAt: Date.now(),
    admission: new SqlAdmission(POOL_MAX, settings.PROJECT_DB_ACQUIRE_TIMEOUT_MS, settings.PROJECT_DB_MAX_WAITING,
      () => { entry.lastUsedAt = Date.now(); }, kind => { metrics.errors[kind]++; },
      (seconds, outcome) => sqlMetrics.observeAcquire(metrics, seconds, outcome)),
  };
  entry.sql = admitSql(pool, entry.admission);
  pools.set(projectId, entry);

  logger.debug(`[ProjectDB] Pool created for ${projectId} (${pools.size} active)`);
  return entry.sql;
}

/**
 * Close and remove the pool for a project.
 */
export async function closeProjectDb(projectId: string): Promise<void> {
  const entry = pools.get(projectId);
  if (entry) {
    await closeEntry(projectId, entry);
    logger.debug(`[ProjectDB] Pool closed for ${projectId} (${pools.size} active)`);
  }
}

function closeEntry(projectId: string, entry: PoolEntry): Promise<void> {
  if (!entry.closing) entry.closing = (async () => {
    await entry.admission.close();
    await entry.raw.end();
    if (pools.get(projectId) === entry) pools.delete(projectId);
  })();
  return entry.closing;
}

function evictOldest(): boolean {
  let oldestKey: string | null = null;
  let oldestTime = Infinity;

  for (const [key, entry] of pools) {
    if (!entry.closing && !entry.admission.busy && entry.lastUsedAt < oldestTime) {
      oldestTime = entry.lastUsedAt;
      oldestKey = key;
    }
  }

  if (oldestKey) {
    const entry = pools.get(oldestKey);
    if (entry) {
      // Empty admission queue: no operation can enter while close drains.
      void closeEntry(oldestKey, entry).catch(error => logger.warn("[ProjectDB] Pool close failed", { code: error?.code }));
      pools.delete(oldestKey);
      logger.debug(`[ProjectDB] Evicted pool for ${oldestKey} (idle)`);
      return true;
    }
  }
  return false;
}

// ─── Periodic Cleanup ────────────────────────────────────────────────────────

setInterval(() => {
  const now = Date.now();
  const toEvict: string[] = [];

  for (const [key, entry] of pools) {
    if (!entry.closing && !entry.admission.busy && now - entry.lastUsedAt > POOL_IDLE_EVICTION_MS) {
      toEvict.push(key);
    }
  }

  for (const key of toEvict) {
    const entry = pools.get(key);
    if (entry) {
      void closeEntry(key, entry).catch(error => logger.warn("[ProjectDB] Idle pool close failed", { code: error?.code }));
    }
  }

  if (toEvict.length > 0) {
    logger.debug(`[ProjectDB] Evicted ${toEvict.length} idle pools (${pools.size} active)`);
  }
}, 60000); // Check every minute

// ─── Stats ───────────────────────────────────────────────────────────────────

export function getProjectDbMetrics(): string {
  return sqlMetrics.render(pools.values());
}

export function getProjectDbStats() {
  return {
    activePools: pools.size,
    activeOperations: [...pools.values()].reduce((n, entry) => n + entry.admission.active, 0),
    waitingOperations: [...pools.values()].reduce((n, entry) => n + entry.admission.waiting, 0),
    maxPools: MAX_POOLS,
    poolMax: POOL_MAX,
    // Upper bound of physical connections this pod can hold against project DBs
    // right now (every active pool × its max). Watch this against the backend's
    // max_connections — if it approaches the limit, route DBs via pgbouncer or
    // lower PROJECT_DB_POOL_MAX / PROJECT_DB_MAX_POOLS.
    maxConnectionsCeiling: pools.size * POOL_MAX,
    hardConnectionsCeiling: MAX_POOLS * POOL_MAX,
  };
}
