/**
 * Parameter type resolver — asks Postgres "what type is each $N?" via the
 * Describe protocol exposed by postgres.js (`sql.unsafe(query).describe()`).
 *
 * WHY THIS EXISTS
 * ===============
 * postgres.js can fail to bind plain JS values when Postgres has inferred a
 * specific type for the parameter from the surrounding SQL (e.g. uuid column
 * on the other side of `=`). Shape-based detection in `./typed-binds.ts` works
 * for ~99% of cases but can mis-tag (e.g. tagging a UUID-shaped value as uuid
 * when it's compared against a TEXT column from better-auth).
 *
 * Postgres knows the right answer. Describe protocol returns the parameter
 * OIDs Postgres inferred from the prepared statement, so we can type each
 * bind exactly the way Postgres expects it. Source of truth.
 *
 * COST MODEL
 * ==========
 * - First time we see a query: 1 extra Describe round-trip to Postgres.
 *   This is amortized — postgres.js prepares the statement on the same
 *   connection, so the subsequent Execute reuses it. Net cost ≈ what
 *   postgres.js was already going to do internally.
 * - Cached afterwards: O(1) Map lookup, zero round-trips.
 *
 * CACHE
 * =====
 * Per-Sql-instance LRU (WeakMap → Map). The Sql instance is project-scoped
 * in pool mode, so each project has its own cache. Bounded at 1000 entries
 * to prevent unbounded growth from agent-generated dynamic queries.
 *
 * FAILURE MODE
 * ============
 * If `describe()` throws (unusual SQL, network blip, schema lock), we throw
 * too — the caller (`typeBindValuesAuto`) catches and falls back to shape
 * detection. The query still runs, just with the older C-tier typing.
 */

const MAX_CACHE_ENTRIES = 1000;

type ParamOidsCache = Map<string, Promise<number[]>>;

// One LRU cache per Sql instance (project). WeakMap so caches GC with their
// Sql instance — important in pool mode where projects come and go.
const cachesPerSql = new WeakMap<object, ParamOidsCache>();

function getCacheFor(sql: any): ParamOidsCache {
  let cache = cachesPerSql.get(sql);
  if (!cache) {
    cache = new Map();
    cachesPerSql.set(sql, cache);
  }
  return cache;
}

/** Re-insert to mark recently used (Map preserves insertion order in JS). */
function bumpLRU(cache: ParamOidsCache, key: string, value: Promise<number[]>): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  // Evict oldest if over capacity
  if (cache.size > MAX_CACHE_ENTRIES) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
}

/**
 * Get the parameter OIDs Postgres infers for `query`, caching per Sql instance.
 *
 * The cache stores the Promise (not the resolved value) so concurrent calls
 * for the same query share a single in-flight Describe. If the Describe
 * rejects, we evict the entry so a future call can retry.
 */
export async function getParamTypes(sql: any, query: string): Promise<number[]> {
  if (!sql || typeof sql.unsafe !== "function") return [];
  const cache = getCacheFor(sql);

  const cached = cache.get(query);
  if (cached) {
    bumpLRU(cache, query, cached);
    return cached;
  }

  // Fire describe. Cache the promise so concurrent calls coalesce.
  const promise = (async () => {
    const stmt: any = await sql.unsafe(query).describe();
    // postgres.js returns { types: number[], columns, ... }
    const types: number[] = Array.isArray(stmt?.types) ? stmt.types : [];
    return types;
  })();

  // Evict on failure so a retry can re-fetch.
  promise.catch(() => {
    if (cache.get(query) === promise) cache.delete(query);
  });

  bumpLRU(cache, query, promise);
  return promise;
}

/**
 * Test/debug helper. NOT used in production — exported only so tests can
 * verify cache behavior and reset between runs.
 */
export function _clearParamTypeCacheFor(sql: any): void {
  cachesPerSql.delete(sql);
}

export const _PARAM_TYPE_CACHE_MAX = MAX_CACHE_ENTRIES;
