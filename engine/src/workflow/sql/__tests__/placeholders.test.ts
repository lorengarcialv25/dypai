import { describe, expect, it } from "bun:test";
import {
  processRuntimePlaceholders,
  _EMPTY_PLACEHOLDER_VALUES_BECOME_NULL_LITERAL,
  _normalizeRedundantNullSafetyPatterns,
} from "../placeholders";

const UUID = "5e5e5e5e-0000-4000-8000-000000000085";

/**
 * IMPORTANT: This file's job is purely structural — turn `${name}` placeholders
 * into `$N` bind markers and a parallel `params[]` array. We do NOT inject
 * `::cast` clauses into the SQL based on value shape.
 *
 * Type tagging happens in a separate layer (see `../typed-binds.ts`) right
 * before `sql.unsafe(query, values)`, by wrapping each value with
 * `sql.typed(value, oid)`. That keeps the SQL clean and works correctly
 * with postgres.js' prepared-statement type inference.
 */
describe("processRuntimePlaceholders — placeholders inside string literals are literal text", () => {
  it("does not substitute ${...} inside a single-quoted string literal", () => {
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO m (body) VALUES ('Hola ${input.name}, bienvenido')",
      { input: { name: "Ana" } }
    );
    expect(query).toBe("INSERT INTO m (body) VALUES ('Hola ${input.name}, bienvenido')");
    expect(params).toEqual([]);
  });

  it("still substitutes the same placeholder outside the quotes", () => {
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO m (label, body) VALUES (${input.name}, 'Hola ${input.name}')",
      { input: { name: "Ana" } }
    );
    expect(query).toBe("INSERT INTO m (label, body) VALUES ($1, 'Hola ${input.name}')");
    expect(params).toEqual(["Ana"]);
  });

  it("ignores placeholders inside line comments", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT 1 -- ${input.secret}\nWHERE id = ${input.id}",
      { input: { secret: "x", id: "42" } }
    );
    expect(query).toBe("SELECT 1 -- ${input.secret}\nWHERE id = $1");
    expect(params).toEqual(["42"]);
  });
});

describe("processRuntimePlaceholders — cross-step refs via resolveContextPath", () => {
  // Field regression ("Required field missing on public.citas"): the compiled
  // SQL referenced ${vars.cliente.id} but the flat context had no node results,
  // so the value silently became literal NULL and every chained insert failed
  // its NOT NULL constraint. The workflow context resolver fixes the lookup.
  it("resolves ${vars.step.col} through the context resolver as a bind param", () => {
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO public.citas (cliente_id, fecha) VALUES (${vars.cliente.id}::uuid, ${input.fecha}::date)",
      {
        input: { fecha: "2026-06-12" },
        resolveContextPath: (path) => (path === "vars.cliente.id" ? UUID : undefined),
      }
    );
    expect(query).toBe(
      "INSERT INTO public.citas (cliente_id, fecha) VALUES ($1::uuid, $2::date)"
    );
    expect(params).toEqual([UUID, "2026-06-12"]);
  });

  it("resolves bracket-indexed paths like ${vars.rows[0].id}", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM t WHERE id = ${vars.rows[0].id}",
      {
        resolveContextPath: (path) => (path === "vars.rows[0].id" ? UUID : undefined),
      }
    );
    expect(query).toBe("SELECT * FROM t WHERE id = $1");
    expect(params).toEqual([UUID]);
  });

  it("keeps NULL semantics when the resolver also misses", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM t WHERE id = ${vars.missing.id}",
      { resolveContextPath: () => undefined }
    );
    expect(query).toBe("SELECT * FROM t WHERE id = NULL");
    expect(params).toEqual([]);
  });

  it("keeps NULL semantics without a resolver (legacy callers)", () => {
    const { query } = processRuntimePlaceholders(
      "SELECT * FROM t WHERE id = ${vars.cliente.id}",
      {}
    );
    expect(query).toBe("SELECT * FROM t WHERE id = NULL");
  });

  it("flat input/params context wins over the resolver", () => {
    const { params } = processRuntimePlaceholders(
      "SELECT * FROM t WHERE a = ${input.x}",
      {
        input: { x: "flat" },
        resolveContextPath: () => "resolved",
      }
    );
    expect(params).toEqual(["flat"]);
  });
});

describe("processRuntimePlaceholders — bind without injected casts", () => {
  it("emits a plain $N for a UUID-shaped string (no ::uuid cast)", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM projects WHERE user_id = ${current_user_id}",
      { currentUser: { id: UUID } }
    );
    expect(query).toBe("SELECT * FROM projects WHERE user_id = $1");
    expect(params).toEqual([UUID]);
  });

  it("emits plain $N for plain text", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM products WHERE name = ${input.name}",
      { input: { name: "widget" } }
    );
    expect(query).toBe("SELECT * FROM products WHERE name = $1");
    expect(params).toEqual(["widget"]);
  });

  it("serializes plain objects to JSON string but emits plain $N (no ::jsonb)", () => {
    const meta = { device: "ios", v: 2 };
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO events(payload) VALUES (${input.meta})",
      { input: { meta } }
    );
    expect(query).toBe("INSERT INTO events(payload) VALUES ($1)");
    expect(params).toEqual([JSON.stringify(meta)]);
  });

  it("serializes arrays to JSON string but emits plain $N", () => {
    const tags = ["a", "b"];
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO events(tags) VALUES (${input.tags})",
      { input: { tags } }
    );
    expect(query).toBe("INSERT INTO events(tags) VALUES ($1)");
    expect(params).toEqual([JSON.stringify(tags)]);
  });

  it("serializes Date to ISO string but emits plain $N", () => {
    const d = new Date("2026-04-16T10:00:00.000Z");
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO events(occurred_at) VALUES (${input.when})",
      { input: { when: d } }
    );
    expect(query).toBe("INSERT INTO events(occurred_at) VALUES ($1)");
    expect(params).toEqual([d.toISOString()]);
  });

  it("emits plain $N for numbers", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM products WHERE price >= ${input.min}",
      { input: { min: 10 } }
    );
    expect(query).toBe("SELECT * FROM products WHERE price >= $1");
    expect(params).toEqual([10]);
  });

  it("emits plain $N for booleans", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM products WHERE active = ${input.active}",
      { input: { active: true } }
    );
    expect(query).toBe("SELECT * FROM products WHERE active = $1");
    expect(params).toEqual([true]);
  });

  it("reuses the bind index when the same placeholder appears multiple times", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM a WHERE id = ${current_user_id} OR owner = ${current_user_id}",
      { currentUser: { id: UUID } }
    );
    expect(query).toBe("SELECT * FROM a WHERE id = $1 OR owner = $1");
    expect(params).toEqual([UUID]);
  });

  it("keeps independent binds for distinct params.* slots with the same resolved value", () => {
    // Compiler emits ${params.coach} / ${params.user}; stepExecutor resolves
    // both from currentUserId() to the same string before this runs.
    const { query, params } = processRuntimePlaceholders(
      "SELECT 1 WHERE coach_id = ${params.coach}::uuid AND user_id = ${params.user}",
      { params: { coach: UUID, user: UUID } },
    );
    expect(query).toBe("SELECT 1 WHERE coach_id = $1::uuid AND user_id = $2");
    expect(params).toEqual([UUID, UUID]);
    expect(params.length).toBe(2);
  });

  it("treats non-UUID strings as plain text (already covered, kept for regression)", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM users WHERE token = ${input.token}",
      { input: { token: "abc-not-a-uuid" } }
    );
    expect(query).toBe("SELECT * FROM users WHERE token = $1");
    expect(params).toEqual(["abc-not-a-uuid"]);
  });

  it("emits NULL (not a bind) for null/missing values", () => {
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM users WHERE last_login = ${input.when}",
      { input: { when: null } }
    );
    expect(query).toBe("SELECT * FROM users WHERE last_login = NULL");
    expect(params).toEqual([]);
  });

  it("preserves empty string as a bind param (create-page regression)", () => {
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO public.pages (title) VALUES (${input.title})",
      { input: { title: "" } }
    );
    expect(query).toBe("INSERT INTO public.pages (title) VALUES ($1)");
    expect(params).toEqual([""]);
  });

  it("preserves falsy non-null values (0, false)", () => {
    const zero = processRuntimePlaceholders(
      "UPDATE items SET qty = ${input.qty} WHERE active = ${input.active}",
      { input: { qty: 0, active: false } }
    );
    expect(zero.query).toBe("UPDATE items SET qty = $1 WHERE active = $2");
    expect(zero.params).toEqual([0, false]);
  });

  it("preserves explicit NULLIF empty-string semantics in SQL", () => {
    const { query, params } = processRuntimePlaceholders(
      "INSERT INTO public.pages (parent_id) VALUES (NULLIF(${input.parent_id}, '')::uuid)",
      { input: { parent_id: "" } }
    );
    expect(query).toBe(
      "INSERT INTO public.pages (parent_id) VALUES (NULLIF($1, '')::uuid)"
    );
    expect(params).toEqual([""]);
  });

  it("respects user-authored ::uuid casts in their SQL (engine doesn't strip them)", () => {
    // If a user explicitly writes `${x}::uuid`, the cast stays in the SQL,
    // applied AFTER the bind site. That's the correct way to type-hint.
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM auth.users WHERE id = ${current_user_id}::uuid",
      { currentUser: { id: UUID } }
    );
    expect(query).toBe("SELECT * FROM auth.users WHERE id = $1::uuid");
    expect(params).toEqual([UUID]);
  });
});

/**
 * Legacy NULLIF normalization helper — disabled in the runtime pipeline since
 * empty strings are real bind values. Kept exported for direct unit tests.
 */
describe("normalizeRedundantNullSafetyPatterns (legacy helper, not in pipeline)", () => {
  it("INVARIANT lock: empty placeholder values bind as ''", () => {
    expect(_EMPTY_PLACEHOLDER_VALUES_BECOME_NULL_LITERAL).toBe(false);
    const { query, params } = processRuntimePlaceholders(
      "SELECT * FROM t WHERE col = ${input.x}",
      { input: { x: "" } }
    );
    expect(query).toBe("SELECT * FROM t WHERE col = $1");
    expect(params).toEqual([""]);
  });

  describe("pipeline does NOT rewrite user SQL (NULLIF preserved)", () => {
    it("keeps NULLIF($1, '') when value is bound", () => {
      const { query, params } = processRuntimePlaceholders(
        "SELECT NULLIF(${input.x}, '') AS clean FROM t",
        { input: { x: "v" } }
      );
      expect(query).toBe("SELECT NULLIF($1, '') AS clean FROM t");
      expect(params).toEqual(["v"]);
    });

    it("keeps defensive `(NULLIF($1, '') IS NULL OR cond)` intact", () => {
      const { query, params } = processRuntimePlaceholders(
        "SELECT * FROM tasks t WHERE (NULLIF(${input.worker_id}, '') IS NULL OR t.worker_id = ${input.worker_id})",
        { input: { worker_id: UUID } }
      );
      expect(query).toBe(
        "SELECT * FROM tasks t WHERE (NULLIF($1, '') IS NULL OR t.worker_id = $1)"
      );
      expect(params).toEqual([UUID]);
    });

    it("keeps NULLIF($1, NULL) intact", () => {
      const { query } = processRuntimePlaceholders(
        "SELECT * FROM t WHERE NULLIF(${input.x}, NULL) = 'a'",
        { input: { x: "a" } }
      );
      expect(query).toBe("SELECT * FROM t WHERE NULLIF($1, NULL) = 'a'");
    });

    it("keeps outer ::cast on NULLIF", () => {
      const { query, params } = processRuntimePlaceholders(
        "SELECT NULLIF(${input.x}, '')::uuid AS id",
        { input: { x: UUID } }
      );
      expect(query).toBe("SELECT NULLIF($1, '')::uuid AS id");
      expect(params).toEqual([UUID]);
    });

    it("keeps nested NULLIF unchanged", () => {
      const { query } = processRuntimePlaceholders(
        "SELECT NULLIF(NULLIF(${input.x}, ''), 'sentinel') FROM t",
        { input: { x: "v" } }
      );
      expect(query).toBe("SELECT NULLIF(NULLIF($1, ''), 'sentinel') FROM t");
    });

    it("keeps multiple NULLIF clauses in the same query", () => {
      const { query } = processRuntimePlaceholders(
        "SELECT * FROM t WHERE (NULLIF(${input.a}, '') IS NULL OR a = ${input.a}) AND (NULLIF(${input.b}, '') IS NULL OR b = ${input.b})",
        { input: { a: "x", b: "y" } }
      );
      expect(query).toBe(
        "SELECT * FROM t WHERE (NULLIF($1, '') IS NULL OR a = $1) AND (NULLIF($2, '') IS NULL OR b = $2)"
      );
    });
  });

  describe("direct helper rewrites (when explicitly invoked)", () => {
    it("rewrites NULLIF($1, '') → $1 (Pass 1 only, when no surrounding OR)", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT NULLIF($1, '') AS clean FROM t",
        new Set([1])
      );
      expect(out).toBe("SELECT $1 AS clean FROM t");
    });

    it("collapses defensive `(NULLIF($1, '') IS NULL OR cond)` → `(cond)`", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT * FROM tasks t WHERE (NULLIF($1, '') IS NULL OR t.worker_id = $1)",
        new Set([1])
      );
      expect(out).toBe("SELECT * FROM tasks t WHERE (t.worker_id = $1)");
    });

    it("rewrites NULLIF($1, NULL) → $1", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT * FROM t WHERE NULLIF($1, NULL) = 'a'",
        new Set([1])
      );
      expect(out).toBe("SELECT * FROM t WHERE $1 = 'a'");
    });

    it("preserves outer ::cast on rewritten NULLIF", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT NULLIF($1, '')::uuid AS id",
        new Set([1])
      );
      expect(out).toBe("SELECT $1::uuid AS id");
    });

    it("is case-insensitive (nullif / NULLIF / Nullif)", () => {
      const out1 = _normalizeRedundantNullSafetyPatterns(
        "SELECT nullif($1, '') FROM t",
        new Set([1])
      );
      const out2 = _normalizeRedundantNullSafetyPatterns(
        "SELECT Nullif($1, '') FROM t",
        new Set([1])
      );
      expect(out1).toBe("SELECT $1 FROM t");
      expect(out2).toBe("SELECT $1 FROM t");
    });

    it("tolerates whitespace inside the NULLIF call", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT NULLIF (  $1   ,   ''  ) FROM t",
        new Set([1])
      );
      expect(out).toBe("SELECT $1 FROM t");
    });

    it("handles nested NULLIF — innermost reduces, outer with non-empty literal stays", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT NULLIF(NULLIF($1, ''), 'sentinel') FROM t",
        new Set([1])
      );
      expect(out).toBe("SELECT NULLIF($1, 'sentinel') FROM t");
    });

    it("rewrites all occurrences in the same query", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT * FROM t WHERE (NULLIF($1, '') IS NULL OR a = $1) AND (NULLIF($2, '') IS NULL OR b = $2)",
        new Set([1, 2])
      );
      expect(out).toBe("SELECT * FROM t WHERE (a = $1) AND (b = $2)");
    });
  });

  describe("no-touch cases (must NOT rewrite)", () => {
    it("does NOT touch COALESCE($N, '') — different semantics", () => {
      // COALESCE returns '' (not NULL) when $N is NULL. This is a real
      // transformation, not a redundant safety check. Leave alone.
      const { query } = processRuntimePlaceholders(
        "SELECT COALESCE(${input.x}, '') FROM t",
        { input: { x: "v" } }
      );
      expect(query).toBe("SELECT COALESCE($1, '') FROM t");
    });

    it("does NOT touch NULLIF($N, $M) — both are binds", () => {
      const { query } = processRuntimePlaceholders(
        "SELECT NULLIF(${input.a}, ${input.b}) FROM t",
        { input: { a: "x", b: "y" } }
      );
      expect(query).toBe("SELECT NULLIF($1, $2) FROM t");
    });

    it("does NOT touch NULLIF($N, 'literal-non-empty')", () => {
      const { query } = processRuntimePlaceholders(
        "SELECT NULLIF(${input.x}, 'sentinel') FROM t",
        { input: { x: "v" } }
      );
      expect(query).toBe("SELECT NULLIF($1, 'sentinel') FROM t");
    });

    it("does NOT touch NULLIF($N, 0)", () => {
      const { query } = processRuntimePlaceholders(
        "SELECT NULLIF(${input.x}, 0) FROM t",
        { input: { x: 5 } }
      );
      expect(query).toBe("SELECT NULLIF($1, 0) FROM t");
    });

    it("does NOT touch literal $1 a user wrote outside our placeholder system", () => {
      // We only normalize $N indices we generated. If somehow a user wrote
      // `NULLIF($1, '')` literally without it being in our paramMap, we leave
      // it alone (defensive — that path shouldn't normally happen here).
      // Use the helper directly with an empty generated set.
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT NULLIF($1, '') FROM t",
        new Set<number>()
      );
      expect(out).toBe("SELECT NULLIF($1, '') FROM t");
    });

    it("does NOT match NULLIF($1, '''') inside a string literal (escaped quotes)", () => {
      // Pattern inside a single-quoted string with SQL-escaped quotes (`''''`
      // for two literal `''`). Our regex requires exactly `''`, so the four-
      // quote sequence does not match — confirmed safe.
      const out = _normalizeRedundantNullSafetyPatterns(
        "SELECT 'NULLIF($1, '''')' AS doc FROM t",
        new Set([1])
      );
      expect(out).toBe("SELECT 'NULLIF($1, '''')' AS doc FROM t");
    });
  });

  describe("interaction with typed-bind skipping", () => {
    it("keeps NULLIF and explicit ::cast hints in user SQL", () => {
      const { query, params, skipTypingIndices } = processRuntimePlaceholders(
        "SELECT * FROM t WHERE (NULLIF(${input.x}, '') IS NULL OR id = ${input.x}::uuid)",
        { input: { x: UUID } }
      );
      expect(query).toBe(
        "SELECT * FROM t WHERE (NULLIF($1, '') IS NULL OR id = $1::uuid)"
      );
      expect(params).toEqual([UUID]);
      expect(skipTypingIndices.has(0)).toBe(true);
    });
  });

  /**
   * Pass 2 — `($N IS NULL OR <pred>)` → `(<pred>)` when $N is in <pred>.
   *
   * This exists to fix a separate failure mode from Pass 1: even after the
   * NULLIF wrapper is gone, the residual `($N IS NULL OR ...)` still trips
   * Postgres' type inference on length-qualified varchar columns and similar.
   * Eliminating the dead branch lets PG resolve $N from the unambiguous usage
   * inside <pred>.
   */
  describe("Pass 2 — collapse `($N IS NULL OR <pred>)`", () => {
    it("collapses to (cond) when $N appears in cond — varchar regression", () => {
      // Direct test of Pass 2 via the helper. Mimics the post-Pass-1 state of
      // MiCampo's `obtener_transacciones` for the `t.type` (varchar(20)) column.
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE ($2 IS NULL OR t.type = $2)",
        new Set([2])
      );
      expect(out).toBe("WHERE (t.type = $2)");
    });

    it("collapses ILIKE-with-concat predicates", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE ($1 IS NULL OR t.x ILIKE '%' || $1 || '%' OR t.y ILIKE '%' || $1 || '%')",
        new Set([1])
      );
      expect(out).toBe(
        "WHERE (t.x ILIKE '%' || $1 || '%' OR t.y ILIKE '%' || $1 || '%')"
      );
    });

    it("is case-insensitive (`is null` / `IS NULL` / `or` / `OR`)", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE ($1 is null or t.x = $1)",
        new Set([1])
      );
      expect(out).toBe("WHERE (t.x = $1)");
    });

    it("tolerates extra whitespace inside the parens", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE (   $1   IS   NULL   OR   t.x = $1   )",
        new Set([1])
      );
      expect(out).toBe("WHERE (t.x = $1)");
    });

    it("does NOT collapse when $N is missing from the predicate (would orphan the bind)", () => {
      // SAFETY: removing the OR would leave $1 unreferenced in SQL but still
      // present in the values[] array. Driver would either error or misalign
      // subsequent positional binds. We must leave this alone.
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE ($1 IS NULL OR t.x = 'literal')",
        new Set([1])
      );
      expect(out).toBe("WHERE ($1 IS NULL OR t.x = 'literal')");
    });

    it("does NOT collapse when the bind index is not one we generated", () => {
      // A user-written literal $1 that didn't come through our placeholder
      // pipeline shouldn't be touched — same defensive scoping as Pass 1.
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE ($1 IS NULL OR t.x = $1)",
        new Set<number>() // empty — no binds we generated
      );
      expect(out).toBe("WHERE ($1 IS NULL OR t.x = $1)");
    });

    it("does NOT collapse predicates with parens (e.g. subqueries) — accepted limitation", () => {
      // Pass 2 uses a paren-free predicate match for safety. Predicates with
      // subqueries or grouped expressions are left alone; the worst case is
      // "no optimization", same as pre-Layer-1 SQL behavior.
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE ($1 IS NULL OR t.x IN (SELECT id FROM other WHERE x = $1))",
        new Set([1])
      );
      expect(out).toBe(
        "WHERE ($1 IS NULL OR t.x IN (SELECT id FROM other WHERE x = $1))"
      );
    });

    it("collapses multiple independent patterns in the same query", () => {
      const out = _normalizeRedundantNullSafetyPatterns(
        "WHERE ($1 IS NULL OR a = $1) AND ($2 IS NULL OR b = $2) AND c = $3",
        new Set([1, 2, 3])
      );
      expect(out).toBe(
        "WHERE (a = $1) AND (b = $2) AND c = $3"
      );
    });

    it("end-to-end MiCampo `obtener_transacciones` shape — full pipeline", () => {
      const { query, params } = processRuntimePlaceholders(
        `SELECT t.id FROM public.transactions t WHERE t.user_id = \${current_user_id}` +
          ` AND (NULLIF(\${params.worker_id}, '') IS NULL OR t.worker_id = \${params.worker_id})` +
          ` AND (NULLIF(\${params.type}, '') IS NULL OR t.type = \${params.type})` +
          ` AND (NULLIF(\${params.campaign_id}, '') IS NULL OR t.campaign_id = \${params.campaign_id})`,
        {
          currentUser: { id: "user_text_id" },
          params: {
            worker_id: undefined,
            type: "expense",
            campaign_id: UUID,
          },
        }
      );
      expect(query).toBe(
        "SELECT t.id FROM public.transactions t WHERE t.user_id = $1" +
          " AND (NULLIF(NULL, '') IS NULL OR t.worker_id = NULL)" +
          " AND (NULLIF($2, '') IS NULL OR t.type = $2)" +
          " AND (NULLIF($3, '') IS NULL OR t.campaign_id = $3)"
      );
      expect(params).toEqual(["user_text_id", "expense", UUID]);
    });
  });
});
