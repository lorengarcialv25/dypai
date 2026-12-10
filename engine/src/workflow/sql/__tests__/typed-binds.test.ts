import { describe, expect, it } from "bun:test";
import {
  detectCastedBindTypes,
  inferOidFromValue,
  typeBindValues,
  typeBindValuesAuto,
  POSTGRES_OIDS,
} from "../typed-binds";
import { _clearParamTypeCacheFor } from "../param-type-resolver";

const UUID = "5e5e5e5e-0000-4000-8000-000000000085";

describe("inferOidFromValue", () => {
  describe("UUID detection", () => {
    it("detects a canonical UUID v4", () => {
      expect(inferOidFromValue(UUID)).toBe(POSTGRES_OIDS.uuid);
    });

    it("detects an upper-case UUID", () => {
      expect(inferOidFromValue(UUID.toUpperCase())).toBe(POSTGRES_OIDS.uuid);
    });

    it("rejects strings that look almost like UUID but are not", () => {
      expect(inferOidFromValue("not-a-uuid")).toBeNull();
      expect(inferOidFromValue("5e5e5e5e-0000-4000-8000")).toBeNull(); // too short
      expect(inferOidFromValue("5e5e5e5e-0000-4000-8000-000000000085-extra")).toBeNull();
      expect(inferOidFromValue("zzzzzzzz-15cb-4e31-bb77-640af948288a")).toBeNull(); // non-hex
    });

    it("rejects empty string", () => {
      expect(inferOidFromValue("")).toBeNull();
    });
  });

  describe("Timestamp detection", () => {
    it("detects ISO timestamp with timezone", () => {
      expect(inferOidFromValue("2026-04-16T12:34:56Z")).toBe(POSTGRES_OIDS.timestamptz);
      expect(inferOidFromValue("2026-04-16T12:34:56+02:00")).toBe(POSTGRES_OIDS.timestamptz);
      expect(inferOidFromValue("2026-04-16T12:34:56.789Z")).toBe(POSTGRES_OIDS.timestamptz);
    });

    it("detects ISO timestamp without timezone", () => {
      expect(inferOidFromValue("2026-04-16T12:34:56")).toBe(POSTGRES_OIDS.timestamptz);
      expect(inferOidFromValue("2026-04-16T12:34")).toBe(POSTGRES_OIDS.timestamptz);
    });

    it("does NOT classify a date-only string as timestamp", () => {
      expect(inferOidFromValue("2026-04-16")).toBe(POSTGRES_OIDS.date);
    });
  });

  describe("Date detection", () => {
    it("detects ISO date only", () => {
      expect(inferOidFromValue("2026-04-16")).toBe(POSTGRES_OIDS.date);
    });

    it("rejects malformed date", () => {
      expect(inferOidFromValue("2026-4-16")).toBeNull();
      expect(inferOidFromValue("2026/04/16")).toBeNull();
    });
  });

  describe("JSON detection", () => {
    it("detects pre-stringified JSON object", () => {
      expect(inferOidFromValue('{"a":1,"b":"x"}')).toBe(POSTGRES_OIDS.jsonb);
      expect(inferOidFromValue("{}")).toBe(POSTGRES_OIDS.jsonb);
    });

    it("detects pre-stringified JSON array", () => {
      expect(inferOidFromValue("[1,2,3]")).toBe(POSTGRES_OIDS.jsonb);
      expect(inferOidFromValue("[]")).toBe(POSTGRES_OIDS.jsonb);
    });

    it("does not classify SQL fragments as JSON even if braces appear", () => {
      // A normal string with braces somewhere mid-text should not match
      expect(inferOidFromValue("hello {world}")).toBeNull();
    });

    it("does not mis-classify text that LOOKS like JSON but isn't valid", () => {
      // User free-text input that happens to start with { — must NOT be tagged
      expect(inferOidFromValue("{hello world}")).toBeNull();
      expect(inferOidFromValue("[important note]")).toBeNull();
      expect(inferOidFromValue("{not: real json}")).toBeNull();
      expect(inferOidFromValue("{")).toBeNull();
      expect(inferOidFromValue("[")).toBeNull();
    });

    it("detects nested JSON correctly", () => {
      expect(inferOidFromValue('{"nested":{"a":1,"b":[1,2,3]}}')).toBe(POSTGRES_OIDS.jsonb);
      expect(inferOidFromValue('[{"a":1},{"b":2}]')).toBe(POSTGRES_OIDS.jsonb);
    });

    it("recognizes large JSON containers without changing their bind type", () => {
      const huge = '{"a":"' + "x".repeat(101_000) + '"}';
      expect(inferOidFromValue(huge)).toBe(POSTGRES_OIDS.jsonb);
    });

    it("rejects JSON primitives (string/number/bool/null) as jsonb candidates", () => {
      // Only objects and arrays should be tagged as jsonb. Primitives are
      // already first-class types and should bind without typing.
      expect(inferOidFromValue('"just a string"')).toBeNull();
      expect(inferOidFromValue("42")).toBeNull();
      expect(inferOidFromValue("true")).toBeNull();
      expect(inferOidFromValue("null")).toBeNull();
    });
  });

  describe("Pass-through cases", () => {
    it("returns null for plain numbers", () => {
      expect(inferOidFromValue(42)).toBeNull();
      expect(inferOidFromValue(3.14)).toBeNull();
    });

    it("returns null for booleans", () => {
      expect(inferOidFromValue(true)).toBeNull();
      expect(inferOidFromValue(false)).toBeNull();
    });

    it("returns null for null and undefined", () => {
      expect(inferOidFromValue(null)).toBeNull();
      expect(inferOidFromValue(undefined)).toBeNull();
    });

    it("returns null for plain strings", () => {
      expect(inferOidFromValue("hello world")).toBeNull();
      expect(inferOidFromValue("admin")).toBeNull();
      expect(inferOidFromValue("user@example.com")).toBeNull();
    });

    it("returns null for BigInt", () => {
      expect(inferOidFromValue(BigInt(123))).toBeNull();
    });
  });
});

describe("typeBindValues", () => {
  // Mock Sql instance — captures (value, oid) calls so we can assert.
  function mockSql() {
    const calls: Array<{ value: unknown; oid: number }> = [];
    const sql: any = {
      typed: (value: unknown, oid: number) => {
        calls.push({ value, oid });
        return { __typed: true, value, oid };
      },
    };
    return { sql, calls };
  }

  it("wraps UUID strings with sql.typed(value, 2950)", () => {
    const { sql, calls } = mockSql();
    const out = typeBindValues(sql, [UUID]);
    expect(calls).toEqual([{ value: UUID, oid: POSTGRES_OIDS.uuid }]);
    expect((out[0] as any).__typed).toBe(true);
  });

  it("leaves plain strings untyped", () => {
    const { sql, calls } = mockSql();
    const out = typeBindValues(sql, ["just a string"]);
    expect(calls).toEqual([]);
    expect(out).toEqual(["just a string"]);
  });

  it("mixes typed and untyped binds correctly", () => {
    const { sql, calls } = mockSql();
    const out = typeBindValues(sql, [UUID, "search term", 42, "2026-04-16"]);
    expect(calls).toEqual([
      { value: UUID, oid: POSTGRES_OIDS.uuid },
      { value: "2026-04-16", oid: POSTGRES_OIDS.date },
    ]);
    expect((out[0] as any).__typed).toBe(true);
    expect(out[1]).toBe("search term");
    expect(out[2]).toBe(42);
    expect((out[3] as any).__typed).toBe(true);
  });

  it("preserves null values without typing", () => {
    const { sql, calls } = mockSql();
    const out = typeBindValues(sql, [null, UUID, undefined]);
    expect(calls).toEqual([{ value: UUID, oid: POSTGRES_OIDS.uuid }]);
    expect(out[0]).toBeNull();
    expect(out[2]).toBeUndefined();
  });

  it("falls back to raw values when sql.typed is missing", () => {
    const out = typeBindValues({} as any, [UUID, "x"]);
    expect(out).toEqual([UUID, "x"]);
  });

  it("falls back to raw value if sql.typed throws", () => {
    const sql: any = {
      typed: () => { throw new Error("rejected"); },
    };
    const out = typeBindValues(sql, [UUID]);
    expect(out).toEqual([UUID]);
  });

  it("handles an empty array", () => {
    const { sql, calls } = mockSql();
    expect(typeBindValues(sql, [])).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("typed JSON object", () => {
    const { sql, calls } = mockSql();
    typeBindValues(sql, ['{"a":1}']);
    expect(calls).toEqual([{ value: { a: 1 }, oid: POSTGRES_OIDS.jsonb }]);
  });
});

describe("detectCastedBindTypes", () => {
  it("extracts explicit bind cast types by bind index", () => {
    const types = detectCastedBindTypes(
      "SELECT public.fn($1::jsonb, $2::text, $3 :: uuid, $4::int[], $5::pg_catalog.jsonb)",
    );
    expect(types.get(0)).toBe("jsonb");
    expect(types.get(1)).toBe("text");
    expect(types.get(2)).toBe("uuid");
    expect(types.get(3)).toBe("int");
    expect(types.get(4)).toBe("jsonb");
  });
});

/**
 * Layer 2 — `typeBindValuesAuto` integrates Postgres' DESCRIBE protocol
 * (via `param-type-resolver`) as the primary source of bind types, with
 * shape detection as a per-bind fallback. This eliminates the entire family
 * of "shape-detection mistypes" (e.g. UUID-shape value sent to a TEXT column
 * under better-auth) by deferring to Postgres' own type inference.
 *
 * The mock `Sql` here exposes:
 *   - `sql.typed(value, oid)`: tags binds (same contract as the legacy mock).
 *   - `sql.unsafe(query)`: returns an object with a `describe()` method that
 *     resolves to `{ types: number[] }` — matching what postgres.js returns
 *     from the Describe protocol message.
 */
describe("typeBindValuesAuto (Layer 2 — DESCRIBE-driven)", () => {
  function mockSqlWithDescribe(opts: {
    types?: number[];
    describeThrows?: boolean;
  }) {
    const calls: Array<{ value: unknown; oid: number }> = [];
    const sql: any = {
      typed: (value: unknown, oid: number) => {
        calls.push({ value, oid });
        return { __typed: true, value, oid };
      },
      unsafe: (_query: string) => ({
        describe: async () => {
          if (opts.describeThrows) throw new Error("describe failed");
          return { types: opts.types ?? [] };
        },
      }),
    };
    // Each test gets a fresh cache so we deterministically exercise the
    // describe path (otherwise prior tests' OIDs would leak via the LRU).
    _clearParamTypeCacheFor(sql);
    return { sql, calls };
  }

  it("uses Postgres-inferred OIDs from DESCRIBE when available", async () => {
    const { sql, calls } = mockSqlWithDescribe({
      types: [POSTGRES_OIDS.uuid, 25 /* text */],
    });
    const out = await typeBindValuesAuto(
      sql,
      "SELECT * FROM t WHERE id = $1 AND name = $2",
      ["any-string", "hello"], // first is NOT uuid-shaped — would be untyped via shape, PG says uuid
    );
    expect(calls).toEqual([
      { value: "any-string", oid: POSTGRES_OIDS.uuid },
      { value: "hello", oid: 25 },
    ]);
    expect((out[0] as any).__typed).toBe(true);
    expect((out[1] as any).__typed).toBe(true);
  });

  it("falls back to shape detection when PG returns OID 0 (unknown)", async () => {
    // PG can't infer the type (e.g. `SELECT $1` with no context) — we
    // shape-detect per bind. UUID-shape → uuid, plain text → no typing.
    const { sql, calls } = mockSqlWithDescribe({ types: [0, 0] });
    const out = await typeBindValuesAuto(sql, "SELECT $1, $2", [UUID, "plain"]);
    expect(calls).toEqual([{ value: UUID, oid: POSTGRES_OIDS.uuid }]);
    expect((out[0] as any).__typed).toBe(true);
    expect(out[1]).toBe("plain");
  });

  it("MiCampo regression — DESCRIBE failure falls back gracefully without crashing", async () => {
    // `WHERE NULLIF($1, '') IS NULL OR worker_id = $1` is unparseable for
    // PG's prepared-statement type inference (NULLIF wants text, column wants
    // uuid → conflict at PARSE). DESCRIBE rejects. We MUST fall back to the
    // legacy shape-detection path — query still runs.
    //
    // (Note: the actual MiCampo case is also fixed at Layer 1, which strips
    // the NULLIF wrapper before DESCRIBE ever sees it. This test verifies the
    // Layer 2 safety net for OTHER queries where DESCRIBE might fail too.)
    const { sql, calls } = mockSqlWithDescribe({ describeThrows: true });
    const out = await typeBindValuesAuto(
      sql,
      "WHERE NULLIF($1, '') IS NULL OR worker_id = $1",
      [UUID],
    );
    // Fallback used shape detection → tagged as uuid (legacy behavior).
    expect(calls).toEqual([{ value: UUID, oid: POSTGRES_OIDS.uuid }]);
    expect((out[0] as any).__typed).toBe(true);
  });

  it("respects skipIndices — user-typed binds via ${x}::cast are passed raw", async () => {
    // Even if PG says $1 is uuid, the user wrote `${x}::uuid` so the SQL
    // already has the cast. We pass raw text to let the cast drive resolution
    // (preserves better-auth nanoid-vs-legacy-uuid scenarios).
    const { sql, calls } = mockSqlWithDescribe({ types: [POSTGRES_OIDS.uuid] });
    const out = await typeBindValuesAuto(
      sql,
      "SELECT * FROM t WHERE id = $1::uuid",
      [UUID],
      new Set([0]),
    );
    expect(calls).toEqual([]); // never tagged
    expect(out).toEqual([UUID]);
  });

  it("mixes DESCRIBE OIDs and shape fallback per bind correctly", async () => {
    // PG knows $1 (uuid from column), unknown for $2 (passed to a function
    // that doesn't constrain), known $3 (timestamptz from column).
    const { sql, calls } = mockSqlWithDescribe({
      types: [POSTGRES_OIDS.uuid, 0, POSTGRES_OIDS.timestamptz],
    });
    const out = await typeBindValuesAuto(
      sql,
      "INSERT INTO t (id, meta, when_at) VALUES ($1, $2, $3)",
      ["not-a-uuid", "search-term", "2026-04-19T12:00:00Z"],
    );
    expect(calls).toEqual([
      // PG said uuid for $1, override shape "not-a-uuid" → null.
      { value: "not-a-uuid", oid: POSTGRES_OIDS.uuid },
      // $2 unknown → shape detect "search-term" → null → no tag (untyped).
      // $3 PG said timestamptz, matches shape too.
      { value: "2026-04-19T12:00:00Z", oid: POSTGRES_OIDS.timestamptz },
    ]);
    expect(out[1]).toBe("search-term"); // untyped passthrough
  });

  it("empty values array short-circuits without DESCRIBE", async () => {
    const { sql, calls } = mockSqlWithDescribe({ types: [] });
    const out = await typeBindValuesAuto(sql, "SELECT 1", []);
    expect(out).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("returns raw values when sql.typed is missing (defensive — test mocks)", async () => {
    const out = await typeBindValuesAuto({} as any, "SELECT $1", [UUID]);
    expect(out).toEqual([UUID]);
  });

  it("falls back to raw value if sql.typed throws on a specific bind", async () => {
    const sql: any = {
      typed: () => { throw new Error("driver rejected"); },
      unsafe: () => ({ describe: async () => ({ types: [POSTGRES_OIDS.uuid] }) }),
    };
    _clearParamTypeCacheFor(sql);
    const out = await typeBindValuesAuto(sql, "SELECT $1", [UUID]);
    expect(out).toEqual([UUID]); // raw passthrough
  });

  it("preserves null/undefined values without typing", async () => {
    const { sql, calls } = mockSqlWithDescribe({ types: [0, POSTGRES_OIDS.uuid, 0] });
    const out = await typeBindValuesAuto(sql, "SELECT $1, $2, $3", [null, UUID, undefined]);
    expect(calls).toEqual([{ value: UUID, oid: POSTGRES_OIDS.uuid }]);
    expect(out[0]).toBeNull();
    expect((out[1] as any).__typed).toBe(true);
    expect(out[2]).toBeUndefined();
  });

  it("normalizes stringified JSON containers before typed JSONB binds", async () => {
    const { sql, calls } = mockSqlWithDescribe({ types: [POSTGRES_OIDS.jsonb] });
    const out = await typeBindValuesAuto(
      sql,
      "SELECT public.create_storefront_order($1)",
      ['{"items":[{"quantity":1}]}'],
    );

    expect(calls).toEqual([
      { value: { items: [{ quantity: 1 }] }, oid: POSTGRES_OIDS.jsonb },
    ]);
    expect((out[0] as any).__typed).toBe(true);
  });

  it("tags explicit jsonb casts after parsing so the driver does not store a string scalar", async () => {
    const { sql, calls } = mockSqlWithDescribe({ types: [POSTGRES_OIDS.jsonb] });
    const out = await typeBindValuesAuto(
      sql,
      "SELECT public.create_storefront_order($1::jsonb)",
      ['{"items":[{"quantity":1}]}'],
      new Set([0]),
      new Map([[0, "jsonb"]]),
    );

    expect(calls).toEqual([
      { value: { items: [{ quantity: 1 }] }, oid: POSTGRES_OIDS.jsonb },
    ]);
    expect((out[0] as any).__typed).toBe(true);
  });

  it("detects explicit jsonb casts from SQL when caller does not pass cast metadata", async () => {
    const { sql, calls } = mockSqlWithDescribe({ types: [POSTGRES_OIDS.jsonb] });
    const out = await typeBindValuesAuto(
      sql,
      "SELECT public.create_storefront_order($1 :: pg_catalog.jsonb)",
      ['{"items":[{"quantity":1}]}'],
      new Set([0]),
    );

    expect(calls).toEqual([
      { value: { items: [{ quantity: 1 }] }, oid: POSTGRES_OIDS.jsonb },
    ]);
    expect((out[0] as any).__typed).toBe(true);
  });

  it("tags explicit jsonb casts on DESCRIBE fallback", async () => {
    const { sql, calls } = mockSqlWithDescribe({ describeThrows: true });
    const out = await typeBindValuesAuto(
      sql,
      "SELECT public.create_storefront_order($1::jsonb)",
      ['{"items":[{"quantity":1}]}'],
      new Set([0]),
    );

    expect(calls).toEqual([
      { value: { items: [{ quantity: 1 }] }, oid: POSTGRES_OIDS.jsonb },
    ]);
    expect((out[0] as any).__typed).toBe(true);
  });

  it("tags the save-workout shape: COALESCE($1::jsonb) plus a stringified array", async () => {
    const { sql, calls } = mockSqlWithDescribe({ types: [POSTGRES_OIDS.jsonb] });
    const out = await typeBindValuesAuto(
      sql,
      "INSERT INTO public.workouts (bloques_json) SELECT COALESCE($1::jsonb, '[]'::jsonb)",
      ['[{"nombre":"Press principal","ejercicios":[]}]'],
      new Set([0]),
    );

    expect(calls).toEqual([
      {
        value: [{ nombre: "Press principal", ejercicios: [] }],
        oid: POSTGRES_OIDS.jsonb,
      },
    ]);
    expect((out[0] as any).__typed).toBe(true);
  });

  it("leaves explicit uuid casts raw so better-auth text ids still work", async () => {
    const { sql, calls } = mockSqlWithDescribe({ types: [POSTGRES_OIDS.uuid] });
    const out = await typeBindValuesAuto(
      sql,
      "SELECT * FROM t WHERE id = $1::uuid",
      [UUID],
      new Set([0]),
    );
    expect(calls).toEqual([]);
    expect(out).toEqual([UUID]);
  });
});
