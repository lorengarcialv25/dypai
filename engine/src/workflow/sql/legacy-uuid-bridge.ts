/**
 * Legacy UUID bridge — compat layer for `custom_query` operations.
 *
 * THE PROBLEM
 * -----------
 * Apps written in the GoTrue era have `public.<table>.user_id UUID` columns
 * and SQL like `WHERE user_id = ${current_user_id}::uuid`. When the auth
 * stack switched to better-auth, JWT `sub` started arriving as a TEXT nanoid
 * (e.g. "G1LIBXsbMLxUrs99ebCaL9X4auxW26AC"). Casting that nanoid to uuid
 * blows up at the Postgres driver level:
 *
 *   PostgresError: invalid input syntax for type uuid: "G1LIBXsb..."
 *
 * THE BRIDGE
 * ----------
 * `resolveLegacyUuid(jwtSub, email)` returns a stable UUID for the user:
 *
 *   1. If `jwtSub` is already a UUID → return it as-is (no DB hit).
 *   2. Lookup `system.legacy_uuid_map` by jwt_sub. Found → return cached.
 *   3. First-time miss:
 *        a. If `email` matches a row in `auth.users` (legacy GoTrue) →
 *           reuse that historical UUID. The user "claims" their old data.
 *        b. Otherwise → derive a deterministic UUID v5 from the jwt_sub.
 *           Stable across requests, doesn't collide with anything.
 *      Insert into bridge for future O(1) lookups.
 *   4. Cache in-memory (LRU 1000 entries per Sql instance, ~5 min TTL).
 *
 * SCOPE
 * -----
 * Only `custom_query` action calls this. The modern `query` action binds
 * the JWT sub as-is (TEXT). Apps written for `query` never go through the
 * bridge — zero overhead in the modern path.
 *
 * REMOVAL PATH
 * ------------
 * When all legacy apps have been migrated (YAML changed to `operation: query`,
 * columns ALTERed to TEXT, data UPDATEd via the bridge map), this file and
 * `system.legacy_uuid_map` can be deleted. The migration script generates
 * the UPDATE statements from the bridge contents.
 */

import { v5 as uuidv5 } from "uuid";
import { logger } from "../../core/logger";

// Stable namespace for derived UUIDs. Pick once, never change — it's the
// seed for `uuid5(jwt_sub, NS)` so the same nanoid always maps to the same
// UUID across restarts and cache evictions.
const NAMESPACE = "1c5c3d4e-2b9f-4a7d-9e6a-3a1c0d8c5e2f";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_CACHE_ENTRIES = 1000;
const TABLE_ENSURED_FLAG = Symbol("legacyUuidMapTableEnsured");

type Cache = Map<string, string>;
const cachesPerSql = new WeakMap<object, Cache>();

function getCache(sql: any): Cache {
  let cache = cachesPerSql.get(sql);
  if (!cache) {
    cache = new Map();
    cachesPerSql.set(sql, cache);
  }
  return cache;
}

function bumpLRU(cache: Cache, key: string, value: string): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/**
 * Idempotently create `system.legacy_uuid_map` on first use. The table only
 * lives in projects that actually need the bridge — i.e. projects with
 * legacy `custom_query` endpoints. New projects never pay for it.
 *
 * The "ensured" state is cached on the Sql instance via a Symbol so we don't
 * round-trip the CREATE TABLE on every request.
 */
async function ensureBridgeTable(sql: any): Promise<void> {
  if ((sql as any)[TABLE_ENSURED_FLAG]) return;
  try {
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS system.legacy_uuid_map (
        jwt_sub     TEXT PRIMARY KEY,
        app_uuid    UUID NOT NULL,
        email       TEXT,
        source      TEXT NOT NULL DEFAULT 'derived_uuid5',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_legacy_uuid_map_app_uuid
        ON system.legacy_uuid_map(app_uuid);
    `);
    (sql as any)[TABLE_ENSURED_FLAG] = true;
  } catch (e: any) {
    logger.warn(`[LegacyUuidBridge] Could not ensure system.legacy_uuid_map: ${e?.message || e}`);
    // Don't crash — the function below has a fallback path that returns
    // a derived UUID without touching the table.
  }
}

/**
 * Best-effort lookup against legacy GoTrue users by email. Returns null if:
 *  - email is missing,
 *  - auth.users table doesn't exist (modern project, never had GoTrue),
 *  - no row matches.
 * Never throws — failures fall through to the uuid5 fallback.
 */
async function lookupLegacyGoTrueUuid(sql: any, email: string | null | undefined): Promise<string | null> {
  if (!email) return null;
  try {
    const rows = await sql.unsafe(
      `SELECT id::text AS id FROM auth.users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [email],
    );
    if (rows && rows.length > 0 && rows[0].id) {
      return String(rows[0].id);
    }
  } catch (e: any) {
    // auth.users likely doesn't exist (modern project) — fine, fall through.
    logger.debug(`[LegacyUuidBridge] auth.users lookup skipped: ${e?.message || e}`);
  }
  return null;
}

/**
 * Resolve a JWT `sub` into a UUID guaranteed to be valid for `::uuid` casts
 * in legacy SQL. See file header for the full algorithm.
 *
 * Returns the original `jwtSub` unchanged when it is already a UUID. Returns
 * a stable UUID v5 as last resort. Never throws — the worst case is a
 * cache+DB miss followed by an in-memory uuid5 derivation, which is enough
 * to keep the query running.
 */
export async function resolveLegacyUuid(
  sql: any,
  jwtSub: string | null | undefined,
  email?: string | null,
): Promise<string | null> {
  if (!jwtSub) return null;

  // Fast path: already a UUID, nothing to do.
  if (UUID_RE.test(jwtSub)) return jwtSub;

  // In-memory cache.
  const cache = getCache(sql);
  const cached = cache.get(jwtSub);
  if (cached) {
    bumpLRU(cache, jwtSub, cached);
    return cached;
  }

  await ensureBridgeTable(sql);

  // Try the persistent map first.
  try {
    const rows = await sql.unsafe(
      `SELECT app_uuid::text AS app_uuid FROM system.legacy_uuid_map WHERE jwt_sub = $1`,
      [jwtSub],
    );
    if (rows && rows.length > 0 && rows[0].app_uuid) {
      const uuid = String(rows[0].app_uuid);
      bumpLRU(cache, jwtSub, uuid);
      return uuid;
    }
  } catch (e: any) {
    logger.warn(`[LegacyUuidBridge] Bridge lookup failed: ${e?.message || e}`);
  }

  // Cold path: decide which UUID to assign for the first time.
  const goTrueUuid = await lookupLegacyGoTrueUuid(sql, email);
  const appUuid = goTrueUuid ?? uuidv5(jwtSub, NAMESPACE);
  const source = goTrueUuid ? "gotrue_legacy" : "derived_uuid5";

  // Persist for future O(1) lookups. Tolerate races via ON CONFLICT.
  try {
    await sql.unsafe(
      `INSERT INTO system.legacy_uuid_map (jwt_sub, app_uuid, email, source)
       VALUES ($1, $2::uuid, $3, $4)
       ON CONFLICT (jwt_sub) DO NOTHING`,
      [jwtSub, appUuid, email ?? null, source],
    );
  } catch (e: any) {
    logger.warn(`[LegacyUuidBridge] Could not persist bridge entry: ${e?.message || e}`);
  }

  bumpLRU(cache, jwtSub, appUuid);
  return appUuid;
}

/**
 * Test-only helper: clear the in-memory cache for a given Sql instance.
 * Production code does NOT need to call this — entries naturally LRU-evict.
 */
export function _clearLegacyUuidCache(sql: any): void {
  cachesPerSql.delete(sql);
}

// Exported for tests.
export const _LEGACY_UUID_NAMESPACE = NAMESPACE;
export const _MAX_CACHE_ENTRIES = MAX_CACHE_ENTRIES;
