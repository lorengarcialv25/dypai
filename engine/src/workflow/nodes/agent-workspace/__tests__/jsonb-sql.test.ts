import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { pathToPgArray, pgArrayToSegments, toPgTextArray } from "../paths";
import { buildDeepJsonbSetAppendExpr, buildDeepJsonbSetExpr } from "../utils";

describe("buildDeepJsonbSetExpr", () => {
  test("creates parent paths before leaf set", () => {
    const segments = pgArrayToSegments(pathToPgArray("template_data.note"));
    const expr = buildDeepJsonbSetExpr("state", segments, "$2");

    expect(expr).toContain("jsonb_set(state, '{template_data}'::text[]");
    expect(expr).toContain("jsonb_typeof(state #> '{template_data}'::text[]) = 'object'");
    expect(expr).toContain("'{template_data,note}'::text[], $2::jsonb, true");
  });

  test("single segment does not add parent ensures", () => {
    const segments = pgArrayToSegments(pathToPgArray("pending"));
    const expr = buildDeepJsonbSetExpr("state", segments, "$2");
    expect(expr).toBe("jsonb_set(state, '{pending}'::text[], $2::jsonb, true)");
  });

  test("roundtrips pg array literals", () => {
    const path = pathToPgArray("sections.market.content");
    expect(pgArrayToSegments(path)).toEqual(["sections", "market", "content"]);
    expect(toPgTextArray(pgArrayToSegments(path))).toBe(path);
  });
});

describe("buildDeepJsonbSetAppendExpr", () => {
  test("creates parent paths and defaults missing array", () => {
    const segments = pgArrayToSegments(pathToPgArray("evidence.template_data.notes"));
    const expr = buildDeepJsonbSetAppendExpr("state", segments, "$2");

    expect(expr).toContain("'{evidence}'::text[]");
    expect(expr).toContain("'{evidence,template_data}'::text[]");
    expect(expr).toContain("'{evidence,template_data,notes}'::text[]");
    expect(expr).toContain("jsonb_typeof(");
    expect(expr).toContain("= 'array'");
    expect(expr).toContain("jsonb_build_array($2::jsonb)");
  });
});

/** Plain jsonb_set without parent creation — matches PostgreSQL no-op semantics. */
function postgresJsonbSet(
  state: Record<string, unknown>,
  segments: string[],
  value: unknown,
): Record<string, unknown> {
  if (segments.length === 0) return state;

  let current: unknown = state;
  for (const segment of segments.slice(0, -1)) {
    if (current == null || typeof current !== "object" || Array.isArray(current)) {
      return state;
    }
    const obj = current as Record<string, unknown>;
    if (!(segment in obj)) return state;
    current = obj[segment];
  }

  const last = segments[segments.length - 1];
  const clone = structuredClone(state) as Record<string, unknown>;
  let node: Record<string, unknown> = clone;
  for (const segment of segments.slice(0, -1)) {
    node = node[segment] as Record<string, unknown>;
  }
  node[last] = value;
  return clone;
}

describe("PostgreSQL jsonb_set semantics", () => {
  test("plain jsonb_set is a no-op when parent path is missing", () => {
    const next = postgresJsonbSet({}, ["template_data", "note"], "hello");
    expect(next).toEqual({});
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describePostgres = TEST_DATABASE_URL ? describe : describe.skip;

describePostgres("buildDeepJsonbSetExpr against PostgreSQL", () => {
  test("deep set writes nested value from empty object", async () => {
    const sql = postgres(TEST_DATABASE_URL!, { max: 1, connect_timeout: 3 });
    try {
      const segments = pgArrayToSegments(pathToPgArray("template_data.note"));
      const stateExpr = buildDeepJsonbSetExpr("'{}'::jsonb", segments, `$1`);
      const rows = await sql.unsafe(
        `SELECT ${stateExpr} AS state`,
        ["hello"],
      );

      expect(rows[0].state).toEqual({ template_data: { note: "hello" } });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  test("plain jsonb_set still fails without parents (sanity check)", async () => {
    const sql = postgres(TEST_DATABASE_URL!, { max: 1, connect_timeout: 3 });
    try {
      const rows = await sql.unsafe(
        `SELECT jsonb_set('{}'::jsonb, '{template_data,note}'::text[], $1::jsonb, true) AS state`,
        ["hello"],
      );
      expect(rows[0].state).toEqual({});
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  test("deep append creates nested array from empty object", async () => {
    const sql = postgres(TEST_DATABASE_URL!, { max: 1, connect_timeout: 3 });
    try {
      const segments = pgArrayToSegments(pathToPgArray("evidence.template_data.items"));
      const stateExpr = buildDeepJsonbSetAppendExpr("'{}'::jsonb", segments, `$1`);
      const rows = await sql.unsafe(
        `SELECT ${stateExpr} AS state`,
        [{ id: 1 }],
      );

      expect(rows[0].state).toEqual({
        evidence: { template_data: { items: [{ id: 1 }] } },
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  test("deep set replaces scalar parents with objects", async () => {
    const sql = postgres(TEST_DATABASE_URL!, { max: 1, connect_timeout: 3 });
    try {
      const segments = pgArrayToSegments(pathToPgArray("template_data.note"));
      const stateExpr = buildDeepJsonbSetExpr(`'{"template_data":"old"}'::jsonb`, segments, `$1`);
      const rows = await sql.unsafe(
        `SELECT ${stateExpr} AS state`,
        ["hello"],
      );

      expect(rows[0].state).toEqual({ template_data: { note: "hello" } });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  test("deep append replaces non-array leaf with an array", async () => {
    const sql = postgres(TEST_DATABASE_URL!, { max: 1, connect_timeout: 3 });
    try {
      const segments = pgArrayToSegments(pathToPgArray("evidence.template_data.items"));
      const stateExpr = buildDeepJsonbSetAppendExpr(
        `'{"evidence":{"template_data":{"items":{"bad":true}}}}'::jsonb`,
        segments,
        `$1`,
      );
      const rows = await sql.unsafe(
        `SELECT ${stateExpr} AS state`,
        [{ id: 1 }],
      );

      expect(rows[0].state).toEqual({
        evidence: { template_data: { items: [{ id: 1 }] } },
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});
