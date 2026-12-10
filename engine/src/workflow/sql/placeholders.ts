const MAX_QUERY_SIZE = 100_000;
const MAX_FLATTEN_DEPTH = 10;

/**
 * Placeholder semantics (runtime):
 *
 *   - `undefined` / missing → literal `NULL` in SQL (no bind param)
 *   - `null` → literal `NULL`
 *   - `""` → bind param with empty string (NOT null)
 *   - `0`, `false`, empty arrays/objects → preserved as binds
 *
 * Endpoints that want empty string to mean SQL NULL must say so explicitly in
 * SQL, e.g. `NULLIF(${input.parent_id}, '')::uuid` or
 * `COALESCE(NULLIF(${input.title}, ''), 'Sin título')`.
 *
 * `normalizeRedundantNullSafetyPatterns` (exported for tests only) used to
 * strip defensive `NULLIF($N, '')` wrappers under an old invariant that empty
 * strings became literal NULL. That rewrite is DISABLED in the pipeline because
 * it breaks explicit user-authored NULLIF semantics when `""` is a real value.
 */
const EMPTY_PLACEHOLDER_VALUES_BECOME_NULL_LITERAL = false;

// DESIGN NOTE — type-tagging happens at the BIND layer, not in the SQL.
//
// We deliberately do NOT inject `::cast` clauses into the generated SQL based
// on JS value shape. Instead, type information is attached to each bind value
// via `sql.typed(value, oid)` from postgres.js — see `./typed-binds.ts`.
//
// Why this split:
//   1. SQL stays clean and reflects exactly what the user wrote — no surprise
//      `$1::uuid` clauses appearing where a Date or UUID happens to be bound.
//   2. postgres.js can match the bind type to the column type Postgres
//      infers from the prepared statement, so `WHERE uuid_col = $1` works
//      with a JS string that looks like a UUID, with no manual cast needed.
//   3. If a user explicitly writes `${current_user_id}::uuid`, the cast
//      stays in the SQL — both layers agree, no conflict.
//
// This file's job is structural: turn `${name}` placeholders into `$N` bind
// markers and produce a parallel `params[]` array. Type tagging lives in
// the next layer, applied right before `sql.unsafe(query, values)`.
function inferPostgresCast(_val: unknown): string {
  return "";
}

/**
 * Aplana un objeto nested en claves con notación de punto.
 * { input: { search: "foo" } } → { "input.search": "foo" }
 * Solo aplana objetos planos (no arrays, Dates, etc.).
 */
const flattenObject = (
  obj: Record<string, any>,
  prefix = "",
  result: Record<string, any> = {},
  depth = 0
): Record<string, any> => {
  if (depth > MAX_FLATTEN_DEPTH) {
    // This is only an optimization boundary. Referenced deeper values are
    // resolved from rawContext below, never replaced by NULL due to depth.
    return result;
  }
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !(value instanceof Date)
    ) {
      // Mantener la clave padre (por si alguien usa {input} directo)
      result[fullKey] = value;
      flattenObject(value, fullKey, result, depth + 1);
    } else {
      result[fullKey] = value;
    }
  }
  return result;
};

/** Resolve only the requested path, without a depth cutoff or prototype access. */
function ownPathValue(root: Record<string, any>, path: string): unknown {
  const parts = path.replace(/\[(\d+)\]/g, ".$1").split(".");
  let value: unknown = root;
  for (const part of parts) {
    if (!part || value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

/**
 * Half-open ranges of `sql` that are SQL string literals, quoted identifiers,
 * dollar-quoted bodies, or comments — regions where a `${...}` must be treated
 * as literal text, NOT substituted into a bind param. Without this, a template
 * like `VALUES ('Hola ${input.name}')` compiled to `VALUES ('Hola $1')`, where
 * Postgres reads `$1` as literal text inside the string and the surplus bind
 * desynchronizes the parameter list (wrong data stored, or a bind-count error).
 * Mirrors the quote/comment skipping the workflow-core SQL parser already does.
 */
const sqlNonCodeRegions = (sql: string): Array<[number, number]> => {
  const regions: Array<[number, number]> = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" || ch === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        if (sql[i] === ch && sql[i + 1] === ch) { i += 2; continue; }
        if (sql[i] === ch) { i += 1; break; }
        i += 1;
      }
      regions.push([start, i]);
      continue;
    }

    if (ch === "-" && next === "-") {
      const start = i;
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      regions.push([start, i]);
      continue;
    }

    if (ch === "/" && next === "*") {
      const start = i;
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      regions.push([start, i]);
      continue;
    }

    if (ch === "$") {
      const delim = /^\$[a-zA-Z_][a-zA-Z0-9_]*\$|^\$\$/.exec(sql.slice(i))?.[0];
      if (delim) {
        const start = i;
        const end = sql.indexOf(delim, i + delim.length);
        i = end === -1 ? n : end + delim.length;
        regions.push([start, i]);
        continue;
      }
    }

    i += 1;
  }
  return regions;
};

export const processRuntimePlaceholders = (query: string, options: {
  input?: Record<string, any>;
  params?: Record<string, any>;
  currentUser?: any;
  recordId?: any;
  limit?: number;
  offset?: number;
  /**
   * Fallback resolver for placeholder paths not present in the flat
   * input/params context — primarily `vars.<step>.<col>` / `nodes.<step>.<col>`
   * cross-step references. Without it those paths silently became literal
   * NULL, which broke every flow that passed a value from one step to the
   * next inside SQL (NOT NULL violations on insert). The workflow context's
   * resolver applies single-row cardinality unwrapping, matching template
   * placeholder semantics.
   */
  resolveContextPath?: (path: string) => unknown;
}) => {
  if (query.length > MAX_QUERY_SIZE) {
    throw new Error(`Query too large: ${query.length} bytes (max ${MAX_QUERY_SIZE}).`);
  }

  const {
    input = {},
    params = {},
    currentUser,
    recordId,
    limit = 100,
    offset = 0,
    resolveContextPath,
  } = options;

  // 1. Construir el contexto de valores — aplanado con prefijos
  //    Soporta tanto ${search} (clave directa) como ${input.search} (nested)
  const rawContext: Record<string, any> = {
    // Claves directas del input (para ${search}, ${name}, etc.)
    ...input,
    // Claves directas de params
    ...params,
    // Namespaced para acceso explícito (${input.search}, ${params.id})
    input,
    params,
    // Valores del sistema
    limit,
    offset,
    current_user_id: currentUser?.id ?? null,
    record_id: recordId ?? null,
  };

  // Aplanar todo: { input: { search: "foo" } } → { "input.search": "foo", search: "foo" }
  const context = flattenObject(rawContext);

  // 2. Normalizar sintaxis legacy a la sintaxis canónica ${var}:
  //    {{var}} → ${var}, {var} → ${var}
  const normalizeCode = (code: string) => code
    .replace(/\$\{\{([^}]+)\}\}/g, "${$1}") // ${{var}} → ${var}
    .replace(/\{\{([^}]+)\}\}/g, "${$1}")   // {{var}}  → ${var}
    .replace(/(?<!\$)(?<!\{)\{([a-zA-Z0-9_.]+)\}(?!\})/g, "${$1}") // {var} → ${var}
    .replace(/\bLIMIT\s+\$\{limit\}/gi, "${limit}")
    .replace(/\bOFFSET\s+\$\{offset\}/gi, "${offset}");

  // Legacy syntax and LIMIT/OFFSET normalization must never rewrite literal
  // data, quoted identifiers, comments or dollar-quoted function bodies.
  let processedQuery = "";
  let codeStart = 0;
  for (const [start, end] of sqlNonCodeRegions(query)) {
    processedQuery += normalizeCode(query.slice(codeStart, start)) + query.slice(start, end);
    codeStart = end;
  }
  processedQuery += normalizeCode(query.slice(codeStart));

  const values: any[] = [];
  let paramCounter = 1;

  // Reutilizar bind params cuando el mismo placeholder aparece varias veces.
  const paramMap = new Map<string, { idx: number; cast: string }>();

  // Indices (0-based) of bind params that should NOT be type-tagged by the
  // typed-binds layer. Populated when the user wrote an explicit `::cast` next
  // to the placeholder — in that case we respect their intent and bind the
  // raw JS value (string), so Postgres' explicit cast in the SQL drives the
  // type resolution. This preserves backwards compatibility with apps that
  // pre-date better-auth (when `auth.users.id` was uuid, queries wrote
  // `${current_user_id}::uuid` and need a text bind, not a uuid-typed one).
  const skipTypingIndices = new Set<number>();

  // 3. Reemplazo inteligente con Bind Params ($1, $2...)
  //    Soporta puntos en nombres: ${input.search}, ${params.category}, ${search}
  //    También captura un `::tipo` opcional inmediatamente después del placeholder
  //    para marcar que el bind NO se debe auto-tipar (ver skipTypingIndices).
  // Placeholders inside SQL string literals / comments / dollar-quotes are
  // literal text — never substituted. Computed on the post-normalization query
  // so offsets line up with the replace below.
  const skipRegions = sqlNonCodeRegions(processedQuery);
  const offsetInSkipRegion = (offset: number): boolean =>
    skipRegions.some(([start, end]) => offset >= start && offset < end);

  processedQuery = processedQuery.replace(
    // Bracket indexing (vars.step[0].col) is part of the documented placeholder
    // contract; the key charset must accept it so the path reaches the resolver
    // instead of being left as raw text in the SQL.
    /\$\{([a-zA-Z0-9_.\[\]]+)\}(::[a-zA-Z_][a-zA-Z0-9_]*(?:\[\])?)?/g,
    (match, key, explicitCast, offset: number) => {
      if (offsetInSkipRegion(offset)) return match;
      const castSuffix = explicitCast || "";

      // Casos especiales que NO deben ser bind params (son cláusulas SQL)
      if (key === "limit") return `LIMIT ${limit}${castSuffix}`;
      if (key === "offset") return `OFFSET ${offset}${castSuffix}`;
      // SECURITY: ${filters} was previously injected as raw SQL — removed due to injection risk.
      if (key === "filters") return "";

      // Obtener valor del contexto aplanado
      let val = Object.hasOwn(context, key) ? context[key] : undefined;
      if (val === undefined) val = ownPathValue(rawContext, key);

      // Cross-step references (${vars.cliente.id}, ${nodes.x[0].y}) and other
      // workflow-context paths are not in the flat input/params map — resolve
      // them through the workflow context, which applies single-row
      // cardinality unwrapping. Values still become bind params, never SQL text.
      if (val === undefined && resolveContextPath) {
        val = resolveContextPath(key);
      }

      // Missing or explicit null → literal NULL (no bind param).
      // Empty string is a real value and must be bound as ''.
      if (val === undefined || val === null) {
        return `NULL${castSuffix}`;
      }

      // Strings such as "null" and "NaN" are data, not missing values.
      // Invalid JS numbers must fail before SQL executes, never overwrite a
      // nullable column with NULL while returning success.
      if (typeof val === "number" && !Number.isFinite(val)) {
        throw Object.assign(new Error(`SQL_BIND_INVALID_NUMBER: placeholder \${${key}} must contain a finite number.`), { code: "SQL_BIND_INVALID_NUMBER" });
      }

      // Inferir el cast Postgres a partir de la SHAPE del valor ANTES de
      // serializar (Date / object aún tienen su forma original aquí).
      const cast = inferPostgresCast(val);

      // BigInt → string para evitar perdida de precision
      if (typeof val === "bigint") {
        val = val.toString();
      }

      // Date → ISO string (después de inferir el cast como ::timestamptz)
      if (val instanceof Date) {
        val = val.toISOString();
      }

      // Si es objeto/array, convertir a JSON string (después de inferir ::jsonb)
      if (val !== null && typeof val === "object") {
        val = JSON.stringify(val, (_field, value) => {
          if (typeof value === "number" && !Number.isFinite(value)) {
            throw Object.assign(new Error(`SQL_BIND_INVALID_NUMBER: placeholder \${${key}} contains a non-finite JSON number.`), { code: "SQL_BIND_INVALID_NUMBER" });
          }
          return value;
        });
      }

      // Reutilizar bind param si el mismo placeholder ya fue procesado
      const existing = paramMap.get(key);
      if (existing !== undefined) {
        // Si esta segunda aparición tiene ::cast explícito y la primera no
        // lo tenía, marcamos también el índice — ser conservador y skip-typing
        // ante cualquier mención de cast explícito sobre este bind.
        if (explicitCast) skipTypingIndices.add(existing.idx - 1);
        return `$${existing.idx}${castSuffix || existing.cast}`;
      }

      // Agregar a la lista de valores y devolver el placeholder $N (con cast si aplica)
      values.push(val);
      const idx = paramCounter++;
      paramMap.set(key, { idx, cast });
      if (explicitCast) skipTypingIndices.add(idx - 1);
      return `$${idx}${castSuffix || cast}`;
    }
  );

  return {
    query: processedQuery,
    params: values,
    skipTypingIndices,
  };
};

/**
 * Eliminate defensive null-safety patterns from user SQL before it hits the
 * driver. These patterns ALL collapse to no-ops under our placeholder
 * invariant (see `EMPTY_PLACEHOLDER_VALUES_BECOME_NULL_LITERAL`), and they
 * actively break Postgres' parameter type inference.
 *
 * Two passes are applied iteratively:
 *
 * --- PASS 1: Strip NULLIF wrappers ---
 *
 *   `NULLIF($N, '')`     → `$N`
 *   `NULLIF($N, NULL)`   → `$N`
 *
 * Per the invariant, `$N` is never an empty string or null at runtime, so
 * `NULLIF($N, '')` always equals `$N`. The wrapper exists in user SQL purely
 * as a defensive idiom inherited from non-prepared-statement environments.
 * In a typed-bind world it actively HARMS us: Postgres tries to coerce `''`
 * (text) to whatever type `$N` was tagged as (uuid/jsonb/...), failing with
 * "invalid input syntax for type X".
 *
 * --- PASS 2: Collapse `($N IS NULL OR <pred>)` → `(<pred>)` ---
 *
 * After pass 1, the canonical defensive pattern
 * `(NULLIF($N, '') IS NULL OR cond)` becomes `($N IS NULL OR cond)`. By the
 * invariant `$N IS NULL` is constantly false, so the OR collapses to `cond`.
 *
 * WHY THIS PASS IS CRITICAL: Postgres infers parameter types from each
 * `$N`'s usage context. `$N IS NULL` provides ZERO type information. So a
 * query like `($N IS NULL OR t.varchar_col = $N)` leaves Postgres guessing
 * — it can resolve `t.varchar_col = $N` to varchar, but the orphan `$N IS
 * NULL` makes the unification ambiguous and Postgres errors out with
 * "could not determine data type of parameter $N". Eliminating the dead
 * branch removes the ambiguity and lets type inference complete.
 *
 * SAFETY: we only rewrite when `$N` also appears inside `<pred>`. Otherwise
 * the rewrite would orphan the bind (the values array still has it, but the
 * SQL no longer references it), causing a downstream count mismatch.
 *
 * Why we restrict to indices we generated: a user could (very rarely) write
 * literal `$1` in their SQL and pass it via the lower-level `db.query(sql,
 * params)` path. We never see that here, but defensively scope the rewrite
 * to indices in our `paramMap` to avoid action at a distance.
 *
 * NOT normalized:
 *   - `COALESCE($N, '')` — semantics DIFFER: NULL becomes '', not NULL.
 *   - `NULLIF($N, $M)` — both sides are binds, can't statically prove equiv.
 *   - `NULLIF($N, 'something')` — second arg is non-empty literal, real check.
 *   - `NULLIF($N, 0)` or any non-empty/non-NULL literal.
 *   - `($N IS NULL OR <pred>)` where `$N` is NOT in `<pred>` — would orphan.
 *   - Predicates with parens (subqueries, function calls): pass 2 uses a
 *     paren-free predicate match for safety. Acceptable: the worst case is
 *     "we don't apply our optimization", which falls back to original SQL
 *     behavior.
 *
 * Edge cases handled correctly:
 *   - Whitespace: `NULLIF ( $1 , '' )` and `( $1   IS  NULL  OR ... )` match.
 *   - Case: `nullif`, `is null`, `or` are all matched case-insensitively.
 *   - Outer cast preserved: `NULLIF($1, '')::uuid` → `$1::uuid`.
 *   - Nested NULLIF: `NULLIF(NULLIF($1, ''), 'foo')` — inner reduces, outer
 *     becomes `NULLIF($1, 'foo')`, correct (iterative pass 1).
 *   - Multiple OR-predicates: `($1 IS NULL OR t.x = $1 OR t.y ILIKE $1)`
 *     collapses to `(t.x = $1 OR t.y ILIKE $1)` — multiple `$1` references
 *     all preserved.
 *
 * Edge cases NOT handled (acceptable trade-offs):
 *   - Pattern inside a string literal: `WHERE x = 'NULLIF($1, '''')'`. The
 *     escaped quotes (`''''`) don't match our `''` regex, so we don't touch
 *     it. Confirmed safe.
 *   - Pattern inside a SQL comment (`-- NULLIF($1, '')`): would match, but
 *     replacing the comment text has no semantic effect.
 *   - Predicate containing parens — see "NOT normalized" above.
 */
function normalizeRedundantNullSafetyPatterns(
  query: string,
  generatedBindIndices: ReadonlySet<number>,
): string {
  let prev = query;
  // Iterate both passes until stable, to handle interactions (pass 1 enables
  // pass 2; pass 2 might create new patterns pass 1 should re-check after,
  // though that's not realistic in any SQL we've seen). Cap at 5 passes.
  for (let i = 0; i < 5; i++) {
    const afterPass1 = stripNullifWrappers(prev, generatedBindIndices);
    const afterPass2 = collapseRedundantNullCheckOR(afterPass1, generatedBindIndices);
    if (afterPass2 === prev) return prev;
    prev = afterPass2;
  }
  return prev;
}

/** Pass 1 — see comment block above `normalizeRedundantNullSafetyPatterns`. */
function stripNullifWrappers(
  query: string,
  generatedBindIndices: ReadonlySet<number>,
): string {
  const re = /\bNULLIF\s*\(\s*\$(\d+)\s*,\s*(?:''|NULL)\s*\)/gi;
  return query.replace(re, (match, nStr) => {
    const n = parseInt(nStr, 10);
    if (!Number.isFinite(n) || !generatedBindIndices.has(n)) return match;
    return `$${n}`;
  });
}

/** Pass 2 — see comment block above `normalizeRedundantNullSafetyPatterns`. */
function collapseRedundantNullCheckOR(
  query: string,
  generatedBindIndices: ReadonlySet<number>,
): string {
  // Match: ( <ws> $N <ws> IS <ws> NULL <ws> OR <ws> <pred-no-parens> <ws> )
  //
  // The `[^()]+` predicate match deliberately excludes nested parens. The
  // intent is to handle MiCampo's defensive `( $N IS NULL OR t.col = $N )`
  // pattern (and ILIKE-with-concat variants) safely. If a user writes a
  // predicate with subqueries or function calls inside, we leave it alone —
  // the worst case is "no optimization", same SQL behavior as before this
  // function existed.
  const re = /\(\s*\$(\d+)\s+IS\s+NULL\s+OR\s+([^()]+?)\s*\)/gi;

  return query.replace(re, (match, nStr, predicate) => {
    const n = parseInt(nStr, 10);
    if (!Number.isFinite(n) || !generatedBindIndices.has(n)) return match;

    // SAFETY: $N must appear in the predicate. Otherwise eliminating the
    // OR would orphan the bind (still in values[], no $N in SQL). PG would
    // either error or, worse, silently misalign positional binds.
    const bindRe = new RegExp(`\\$${n}\\b`);
    if (!bindRe.test(predicate)) return match;

    // Trim trailing whitespace from predicate and re-wrap in parens to
    // preserve operator precedence around the original parenthesized expr.
    return `(${predicate.trim()})`;
  });
}

// Exported for tests + the layer 2 typed-binds wiring (so it can verify the
// invariant still holds in case anyone refactors this file).
export const _EMPTY_PLACEHOLDER_VALUES_BECOME_NULL_LITERAL =
  EMPTY_PLACEHOLDER_VALUES_BECOME_NULL_LITERAL;
export { normalizeRedundantNullSafetyPatterns as _normalizeRedundantNullSafetyPatterns };
