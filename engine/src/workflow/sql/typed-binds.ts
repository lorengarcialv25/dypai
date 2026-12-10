/**
 * Typed bind values for postgres.js prepared statements.
 *
 * THE PROBLEM
 * -----------
 * postgres.js (Bun) prepares each `sql.unsafe(query, values)` as a real
 * Postgres prepared statement. Postgres replies with the inferred type for
 * each `$N` (e.g. for `WHERE uuid_col = $1` Postgres says "$1 is uuid").
 *
 * If the JS-side bind value is a plain string, postgres.js doesn't know
 * how to send it as the inferred type and throws:
 *
 *   "One of the values does not match the expected type (uuid) in 'unknown'"
 *
 * THE FIX
 * -------
 * Wrap each JS value with `sql.typed(value, OID)` so postgres.js sends the
 * bind WITH the correct Postgres type tag in the protocol. This is the
 * idiomatic postgres.js way of typing binds — it does NOT require touching
 * the user's SQL (no auto-injected `::cast` clauses, which we tried before
 * and broke production for unrelated reasons — see git history).
 *
 * SCOPE
 * -----
 * Used by every node that runs user-authored SQL via `sql.unsafe(...)`:
 *   - dypai-database/actions/query.ts          (canonical)
 *   - dypai-database/actions/custom_query.ts   (legacy alias)
 *   - postgresql/actions/query.ts              (external postgres)
 *   - javascript-code/helpers.ts               (db.query() in JS sandbox)
 *
 * We do NOT touch the tagged-template `sql\`...\`` calls — postgres.js
 * already infers types correctly there from the inlined values.
 *
 * DETECTION (by SHAPE of the serialized value)
 * --------------------------------------------
 * - UUID v1-v8: 8-4-4-4-12 hex pattern → OID 2950 (uuid)
 * - ISO timestamp with time component: `YYYY-MM-DDTHH:MM...` → OID 1184 (timestamptz)
 * - ISO date only: `YYYY-MM-DD` → OID 1082 (date)
 * - Pre-stringified JSON object/array literal → OID 3802 (jsonb)
 * - Everything else: pass through untyped (numbers, plain strings, booleans...)
 *
 * Detection is conservative on purpose: false positives here become wrong
 * binds at runtime, which is worse than no typing. When in doubt, leave
 * the value untyped — postgres.js + Postgres handle most cases fine on
 * their own; we only need typed binds when implicit inference fails.
 */

// Postgres built-in OIDs. Stable since the dawn of time, safe to hardcode.
// See: https://github.com/postgres/postgres/blob/master/src/include/catalog/pg_type.dat
const OID = {
  json: 114,
  uuid: 2950,
  timestamptz: 1184,
  date: 1082,
  jsonb: 3802,
} as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// ISO 8601 with time: `2026-04-16T12:34:56` (with optional fractional + offset/Z)
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
// ISO date only: `2026-04-16`
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Pre-stringified JSON object/array (placeholders.ts already serializes
// objects via JSON.stringify before we see them). The regex is a fast
// pre-filter; we still JSON.parse to confirm it's actually valid JSON
// before tagging — otherwise a user inputting plain text like "{hello}"
// or "[note]" would be mis-tagged as jsonb and PG would reject it.
const JSON_PREFILTER_RE = /^[\x20\t\r\n]*[{\[]/;

function looksLikeJsonContainer(s: string): boolean {
  if (!JSON_PREFILTER_RE.test(s)) return false;
  // Size must not change the bind type: large serialized containers still
  // need JSON typing on the legacy/DESCRIBE-fallback paths.
  try {
    const parsed = JSON.parse(s);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

function parseJsonContainerString(val: unknown): unknown {
  if (typeof val !== "string" || !JSON_PREFILTER_RE.test(val)) return val;
  try {
    // Parse once, independently of shape inference. postgres.js serializes
    // JSON binds itself; leaving a container encoded as a string silently
    // stores a JSON string scalar instead of the original array/object.
    return JSON.parse(val);
  } catch {
    return val;
  }
}

function normalizeValueForOid(val: unknown, oid: number): unknown {
  // postgres.js typed JSON/JSONB binds expect JS objects/arrays. If a
  // pre-stringified JSON container is tagged as json/jsonb, some driver paths
  // encode it as a JSON string value. Normalize both accepted user shapes to
  // the unambiguous JS representation before binding.
  if (oid === OID.json || oid === OID.jsonb) {
    return parseJsonContainerString(val);
  }
  return val;
}

/**
 * Return the Postgres OID that best matches `val`, or `null` for "leave
 * untyped". Pure function — easy to test, no side effects, no `sql` access.
 */
export function inferOidFromValue(val: unknown): number | null {
  if (val === null || val === undefined) return null;

  // Strings: pattern-match well-known shapes.
  if (typeof val === "string") {
    if (UUID_RE.test(val)) return OID.uuid;
    if (ISO_TIMESTAMP_RE.test(val)) return OID.timestamptz;
    if (ISO_DATE_RE.test(val)) return OID.date;
    if (looksLikeJsonContainer(val)) return OID.jsonb;
    return null;
  }

  // Numbers, booleans, BigInt: postgres.js handles these correctly without typing.
  return null;
}

/**
 * Map an array of values to typed binds where shape is unambiguous, leaving
 * the rest untyped. Pass the result straight to `sql.unsafe(query, ...)`.
 *
 * `sql` must be the postgres.js Sql instance — typed binds are produced via
 * `sql.typed(value, oid)` and only that instance can produce them correctly
 * (each Sql instance carries its own type registry).
 *
 * `skipIndices` (optional) — bind positions (0-based) that must NOT be
 * auto-typed from value shape. Populated by `placeholders.ts` when the user
 * wrote an explicit `::cast` next to a placeholder.
 *
 * For `::uuid` / `::text` / etc. we bind the raw JS string so the SQL-level
 * cast drives resolution. That preserves better-auth (`${current_user_id}::uuid`
 * against a text id).
 *
 * `json` / `jsonb` are the exception. Placeholders stringify objects/arrays
 * before we see them. An untyped JS string plus a DESCRIBE type of jsonb
 * makes postgres.js encode a JSON **string scalar** (`"[...]"`, `"{...}"`).
 * INSERT succeeds; `jsonb_array_elements` then 500s the whole list (a workout
 * library app). Those casts must be tagged after parsing the
 * container back to a JS object/array.
 *
 * The rule of thumb: if the user told us the type via `::cast`, trust them —
 * including sending jsonb as jsonb, not as a quoted string.
 */
function jsonOidForExplicitCast(explicitCast: string | undefined): number | null {
  if (explicitCast === "json") return OID.json;
  if (explicitCast === "jsonb") return OID.jsonb;
  return null;
}

function bindSkippedValue(
  sql: any,
  val: unknown,
  explicitCast: string | undefined,
): unknown {
  const jsonOid = jsonOidForExplicitCast(explicitCast);
  if (jsonOid === null) return val;
  const normalized = normalizeValueForOid(val, jsonOid);
  try {
    return sql.typed(normalized, jsonOid);
  } catch {
    return normalized;
  }
}

export function typeBindValues(
  sql: any,
  values: readonly unknown[],
  skipIndices?: ReadonlySet<number>,
  castTypes?: ReadonlyMap<number, string>,
): unknown[] {
  if (!sql || typeof sql.typed !== "function") {
    // Defensive: if `sql.typed` isn't available (test mock, alternative
    // driver), fall back to untyped binds. Better to lose the type tag
    // than to throw.
    return values as unknown[];
  }

  return values.map((val, i) => {
    if (skipIndices?.has(i)) {
      return bindSkippedValue(sql, val, castTypes?.get(i));
    }
    const oid = inferOidFromValue(val);
    if (oid === null) return val;
    try {
      return sql.typed(normalizeValueForOid(val, oid), oid);
    } catch {
      // If the driver rejects the typing for some reason, keep the raw
      // value — Postgres might still coerce it implicitly.
      return val;
    }
  });
}

function normalizeTypeName(rawType: string): string {
  return rawType
    .replace(/\s+/g, "")
    .split(".")
    .pop()
    ?.toLowerCase() || "";
}

/**
 * Scan a SQL string for `$N::type` patterns and return a Set of 0-based bind
 * indices that already carry an explicit cast. Use this when the SQL was NOT
 * produced by `processRuntimePlaceholders` (e.g. raw SQL written by users in
 * the JS Code Node sandbox via `db.query(sql, params)`).
 *
 * Limits:
 *  - Doesn't see casts hidden inside string literals; an unlikely false
 *    positive in pathological inputs is the worst case.
 */
export function detectCastedBindIndices(query: string): Set<number> {
  const indices = new Set<number>();
  if (!query || typeof query !== "string") return indices;
  const re = /\$(\d+)\s*::\s*[a-zA-Z_][a-zA-Z0-9_]*(?:\s*\.\s*[a-zA-Z_][a-zA-Z0-9_]*)?(?:\s*\[\s*\])?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    const oneBased = parseInt(m[1], 10);
    if (Number.isFinite(oneBased) && oneBased >= 1) {
      indices.add(oneBased - 1);
    }
  }
  return indices;
}

export function detectCastedBindTypes(query: string): Map<number, string> {
  const types = new Map<number, string>();
  if (!query || typeof query !== "string") return types;
  const re = /\$(\d+)\s*::\s*([a-zA-Z_][a-zA-Z0-9_]*(?:\s*\.\s*[a-zA-Z_][a-zA-Z0-9_]*)?)(?:\s*\[\s*\])?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    const oneBased = parseInt(m[1], 10);
    if (Number.isFinite(oneBased) && oneBased >= 1) {
      types.set(oneBased - 1, normalizeTypeName(m[2]));
    }
  }
  return types;
}

function normalizeExplicitJsonCasts(
  values: readonly unknown[],
  castTypes: ReadonlyMap<number, string>,
): unknown[] {
  return values.map((val, i) => {
    const explicitCast = castTypes.get(i);
    if (explicitCast === "json" || explicitCast === "jsonb") {
      return parseJsonContainerString(val);
    }
    return val;
  });
}

// Exported for tests + potential future power users.
export const POSTGRES_OIDS = OID;

/**
 * Tag binds using Postgres' own type inference (DESCRIBE protocol) as the
 * primary source of truth, falling back to shape detection per-bind when
 * Postgres returns "unknown" (oid 0) or when DESCRIBE itself fails.
 *
 * This is the recommended runtime path for any node that runs user-authored
 * SQL via `sql.unsafe(query, ...)`. It fixes the entire family of bugs where
 * shape detection mis-classifies a value (e.g. UUID-shaped string sent to a
 * TEXT column under better-auth) — Postgres knows the real column type from
 * the prepared statement and we honor that.
 *
 * COST MODEL
 * ----------
 * - First time a query is executed against this Sql instance: 1 extra
 *   Describe round-trip. Cached afterwards (LRU 1000 per Sql instance, see
 *   `param-type-resolver.ts`). Net cost ≈ what postgres.js was going to do
 *   internally to prepare the statement anyway.
 * - Subsequent executions of the same query: O(1) Map lookup, zero round-trips.
 * - Aggregate impact under realistic load (queries are repeated): negligible.
 *
 * FAILURE MODE
 * ------------
 * If `getParamTypes` throws (Describe rejected, network blip, semantic SQL
 * issue Postgres can't even Describe), we catch and fall back to the legacy
 * shape-detection-only `typeBindValues`. The query still runs. The user's
 * error UX is identical to the pre-Layer-2 behavior in that case.
 *
 * INTERACTION WITH `skipTypingIndices`
 * ------------------------------------
 * `placeholders.ts` flags binds whose placeholder had an explicit `${x}::cast`.
 * For uuid/text/etc. we bind raw so the SQL cast drives resolution (better-auth
 * `${current_user_id}::uuid`). For `json`/`jsonb` we still tag after parsing:
 * an untyped stringified container becomes a jsonb string scalar.
 */
export async function typeBindValuesAuto(
  sql: any,
  query: string,
  values: readonly unknown[],
  skipIndices?: ReadonlySet<number>,
  castTypes?: ReadonlyMap<number, string>,
): Promise<any[]> {
  if (!sql || typeof sql.typed !== "function") return values as any[];
  if (values.length === 0) return [];
  const resolvedCastTypes = castTypes || detectCastedBindTypes(query);
  const normalizedValues = normalizeExplicitJsonCasts(values, resolvedCastTypes);

  // Try DESCRIBE first. We import lazily to avoid a circular-import risk and
  // to keep the legacy `typeBindValues` path fully sync (no async tax for
  // callers that haven't migrated).
  let pgOids: number[] = [];
  try {
    const { getParamTypes } = await import("./param-type-resolver");
    pgOids = await getParamTypes(sql, query);
  } catch {
    // DESCRIBE failed (network, semantic SQL issue, mock without unsafe).
    // Fall back entirely to shape detection — same as legacy behavior.
    return typeBindValues(sql, normalizedValues, skipIndices, resolvedCastTypes);
  }

  return normalizedValues.map((val, i) => {
    if (skipIndices?.has(i)) {
      return bindSkippedValue(sql, val, resolvedCastTypes.get(i));
    }

    // Prefer Postgres' inferred OID when available and meaningful.
    // OID 0 = unknown (Postgres couldn't resolve from context — e.g. `SELECT
    // $1` with no cast). In that case we fall back to shape detection.
    const pgOid = pgOids[i];
    const useOid = pgOid && pgOid !== 0 ? pgOid : inferOidFromValue(val);
    if (useOid === null || useOid === undefined) return val;

    try {
      return sql.typed(normalizeValueForOid(val, useOid), useOid);
    } catch {
      // Driver rejected the typing for some reason — keep raw value.
      return val;
    }
  });
}
