import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import postgres from "postgres";
import { processRuntimePlaceholders } from "../placeholders";
import { typeBindValuesAuto } from "../typed-binds";

const url = process.env.TEST_TYPED_BINDS_DATABASE_URL;
describe.skipIf(!url)("SQL data integrity in real PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  beforeAll(async () => {
    sql = postgres(url!, { max: 1 });
    await sql`CREATE TEMP TABLE integrity_test (id int PRIMARY KEY, body jsonb, label text, amount numeric)`;
    await sql`INSERT INTO integrity_test VALUES (1, '[{"original":true}]', 'original', 42)`;
  });
  afterAll(async () => { if (sql) await sql.end(); });
  async function execute(query: string, input: Record<string, unknown>) {
    const compiled = processRuntimePlaceholders(query, { input });
    return sql.unsafe(compiled.query, await typeBindValuesAuto(sql, compiled.query, compiled.params, compiled.skipTypingIndices));
  }

  it("stores text that resembles null/undefined/NaN exactly", async () => {
    for (const value of ["null", "undefined", "NaN", "", "false"]) {
      await execute("UPDATE integrity_test SET label=${input.value} WHERE id=1", { value });
      const [row] = await sql`SELECT label FROM integrity_test WHERE id=1`;
      expect(row!.label).toBe(value);
    }
  });
  it("preserves whitespace-prefixed small and large JSON arrays", async () => {
    for (const size of [1, 120_000, 1_000_000]) {
      const value = ' \t\r\n' + JSON.stringify([{ text: "ñ".repeat(size), tail: true }]);
      await execute("UPDATE integrity_test SET body=CASE WHEN jsonb_typeof(${input.value}::jsonb)='array' THEN ${input.value}::jsonb ELSE '[]'::jsonb END WHERE id=1", { value });
      const [row] = await sql`SELECT jsonb_typeof(body) AS kind, body = ${value}::text::jsonb AS identical FROM integrity_test WHERE id=1`;
      expect(row).toEqual({ kind: "array", identical: true });
    }
  });
  it("rejects invalid numbers without changing the previously saved row", async () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      await expect(execute("UPDATE integrity_test SET amount=${input.value} WHERE id=1", { value })).rejects.toThrow("SQL_BIND_INVALID_NUMBER");
      await expect(execute("UPDATE integrity_test SET body=${input.value}::jsonb WHERE id=1", { value: { amount: value } })).rejects.toThrow("SQL_BIND_INVALID_NUMBER");
      const [row] = await sql`SELECT amount::text AS amount, body->0->>'tail' AS tail FROM integrity_test WHERE id=1`;
      expect(row).toEqual({ amount: "42", tail: "true" });
    }
  });
  it("does not change embedded literal templates before INSERT/UPDATE", async () => {
    await execute("UPDATE integrity_test SET label='Hello {{name}}; {name}; LIMIT ${limit}' WHERE id=1", {});
    const [row] = await sql`SELECT label FROM integrity_test WHERE id=1`;
    expect(row!.label).toBe("Hello {{name}}; {name}; LIMIT ${limit}");
  });
  it("saves deep and bracket-indexed input values instead of NULL", async () => {
    const input: any = {};
    let node = input;
    const parts = [];
    for (let i = 0; i < 30; i++) { parts.push(`p${i}`); node[parts[i]!] = {}; node = node[parts[i]!]; }
    node.rows = [{ value: "retained" }];
    await execute("UPDATE integrity_test SET label=${input." + parts.join(".") + ".rows[0].value} WHERE id=1", input);
    const [row] = await sql`SELECT label FROM integrity_test WHERE id=1`;
    expect(row!.label).toBe("retained");
  });
});
