import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { DypaiDatabaseQueryNode } from "../dypai-database/actions/query";
import { DypaiDatabaseCustomQueryNode } from "../dypai-database/actions/custom_query";
import { mockContext } from "./helpers";
import { executeCodeBlock } from "../../../core/sandbox";
import { requestConfigStorage } from "../../../core/db";

// Explicit opt-in, never CONFIG_DATABASE_URL or a customer's database.
const url = process.env.DYP400_TEST_POSTGRES_URL;
describe.skipIf(!url)("DYP-400 real Postgres result contract", () => {
  for (const node of [DypaiDatabaseQueryNode, DypaiDatabaseCustomQueryNode]) {
    test(`${node.type}: SQL, cardinality and JSON boundaries`, async () => {
      const sql = postgres(url!, { max: 1, connect_timeout: 5 });
      const run = async (query: string, extra: Record<string, unknown> = {}) => {
        const ctx = mockContext({ query, ...(extra.output_cardinality ? { result_contract_version: 2 } : {}), ...extra });
        ctx.context.currentUser = null as any;
        ctx.sql = sql;
        return node.run(ctx);
      };
      try {
        const result = await run("SELECT generate_series(1,150) AS n", { output_cardinality: "many" });
        expect(JSON.parse(JSON.stringify(result))).toHaveLength(150);
        const single = await run("SELECT 42 AS n", { output_cardinality: "single" });
        expect(single).toEqual({ n: 42 });
        const js = await executeCodeBlock("function main(data, ctx) { return { single_is_array: Array.isArray(ctx.nodes.single), many_count: ctx.nodes.many.length, single_marker: data.n }; }", {
          data: single, nodes: { single, many: result }, env: {}, user: null,
        });
        expect(js.output).toEqual({ single_is_array: false, many_count: 150, single_marker: 42 });
        expect(await run("SELECT 1 WHERE false", { output_cardinality: "zero_or_one" })).toBeNull();
        await expect(run("SELECT 1 WHERE false", { output_cardinality: "single" })).rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
        await expect(run("SELECT generate_series(1,2)", { output_cardinality: "single" })).rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
        await expect(run("SELECT generate_series(1,1001)", { output_cardinality: "many" })).rejects.toMatchObject({ code: "DB_RESULT_LIMIT_EXCEEDED" });
        expect(await run("SELECT generate_series(1,150)")).toHaveLength(100);
        expect(await run("SELECT 42 AS n", { output_cardinality: "single", result_contract_version: 1 })).toEqual([{ n: 42 }]);
        expect(await run("SELECT generate_series(1,150)", { output_cardinality: "many", result_contract_version: 1 })).toHaveLength(100);
        expect(await run("SELECT generate_series(1,150) AS n", { output_cardinality: "many", limit: 10, offset: 20 })).toEqual(Array.from({ length: 10 }, (_, i) => ({ n: 21 + i })));
        // Inner/string/comment LIMITs must not disable the outer safety budget.
        expect(await run("SELECT 'LIMIT 1' AS label, generate_series(1,150) AS n -- LIMIT 1", { output_cardinality: "many" })).toHaveLength(150);
        expect(await run("SELECT * FROM (SELECT generate_series(1,150) AS n LIMIT 150) x LIMIT 12", { output_cardinality: "many" })).toHaveLength(12);
        expect(await run("WITH x AS (SELECT generate_series(1,150) AS n) SELECT * FROM x", { output_cardinality: "many" })).toHaveLength(150);
      } finally {
        await sql.end({ timeout: 1 });
      }
    });
    test(`${node.type}: a v2 write that breaks its contract is rolled back; legacy writes keep autocommit`, async () => {
      const sql = postgres(url!, { max: 2, connect_timeout: 5 });
      const run = async (query: string, extra: Record<string, unknown> = {}) => {
        const ctx = mockContext({ query, ...extra });
        ctx.context.currentUser = null as any;
        ctx.sql = sql;
        return node.run(ctx);
      };
      const v2 = (output_cardinality: string) => ({ output_cardinality, result_contract_version: 2 });
      const table = `dyp400_tx_${String(node.type).replace(/\W/g, "_")}`;
      const count = async (where = "TRUE") => (await sql.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`))[0].n as number;
      try {
        await sql.unsafe(`DROP TABLE IF EXISTS ${table}`);
        await sql.unsafe(`CREATE TABLE ${table}(id serial primary key, v int)`);
        await sql.unsafe(`INSERT INTO ${table}(v) SELECT g FROM generate_series(1,3) g`);
        // single on a 2-row UPDATE: contract error AND no row changed (PostgREST `SQL.condemn` semantics).
        await expect(run(`UPDATE ${table} SET v = -1 WHERE id IN (1,2) RETURNING id`, v2("single"))).rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
        expect(await count("v = -1")).toBe(0);
        // many overflow on INSERT ... RETURNING: nothing inserted.
        await expect(run(`INSERT INTO ${table}(v) SELECT g FROM generate_series(1,1001) g RETURNING id`, v2("many"))).rejects.toMatchObject({ code: "DB_RESULT_LIMIT_EXCEEDED" });
        expect(await count()).toBe(3);
        // A v2 write that honours its contract commits.
        expect(await run(`UPDATE ${table} SET v = 7 WHERE id = 3 RETURNING id, v`, v2("single"))).toEqual({ id: 3, v: 7 });
        expect(await count("v = 7")).toBe(1);
        expect(await run(`DELETE FROM ${table} WHERE id = -999 RETURNING id`, v2("zero_or_one"))).toBeNull();
        // Legacy (v1) keeps autocommit: the same mismatch leaves the write in place, as before.
        expect(await run(`UPDATE ${table} SET v = -1 WHERE id IN (1,2) RETURNING id`, { output_cardinality: "single" })).toHaveLength(2);
        expect(await count("v = -1")).toBe(2);
      } finally {
        await sql.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
        await sql.end({ timeout: 1 });
      }
    });
    test(`${node.type}: a SELECT that calls a writing (VOLATILE) function is rolled back under v2 too`, async () => {
      const sql = postgres(url!, { max: 2, connect_timeout: 5 });
      const run = async (query: string, extra: Record<string, unknown> = {}) => {
        const ctx = mockContext({ query, ...extra });
        ctx.context.currentUser = null as any;
        ctx.sql = sql;
        return node.run(ctx);
      };
      const v2 = (output_cardinality: string) => ({ output_cardinality, result_contract_version: 2 });
      const suffix = String(node.type).replace(/\W/g, "_");
      const table = `dyp400_fn_${suffix}`;
      const fn = `dyp400_write_${suffix}`;
      const count = async () => (await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0].n as number;
      try {
        await sql.unsafe(`DROP TABLE IF EXISTS ${table}`);
        await sql.unsafe(`CREATE TABLE ${table}(id serial primary key, v int)`);
        // The statement starts with SELECT, but the function writes (default volatility is VOLATILE).
        await sql.unsafe(`CREATE OR REPLACE FUNCTION ${fn}(n int) RETURNS SETOF ${table} LANGUAGE sql AS $$
          INSERT INTO ${table}(v) SELECT g FROM generate_series(1, n) g RETURNING *
        $$`);
        // single on a function that inserted two rows: contract error AND nothing persisted.
        await expect(run(`SELECT * FROM ${fn}(2)`, v2("single"))).rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
        expect(await count()).toBe(0);
        // many overflow through the function: nothing persisted either.
        await expect(run(`SELECT * FROM ${fn}(1001)`, v2("many"))).rejects.toMatchObject({ code: "DB_RESULT_LIMIT_EXCEEDED" });
        expect(await count()).toBe(0);
        // Honouring the contract commits, through the same SELECT.
        const inserted = await run(`SELECT * FROM ${fn}(1)`, v2("single"));
        expect(inserted).toMatchObject({ v: 1 });
        expect(await count()).toBe(1);
        expect(await run(`SELECT * FROM ${fn}(3)`, v2("many"))).toHaveLength(3);
        expect(await count()).toBe(4);
        // v1 keeps autocommit: the failed contract is not checked and the write stays.
        expect(await run(`SELECT * FROM ${fn}(2)`, { output_cardinality: "single" })).toHaveLength(2);
        expect(await count()).toBe(6);
      } finally {
        await sql.unsafe(`DROP FUNCTION IF EXISTS ${fn}(int)`).catch(() => {});
        await sql.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
        await sql.end({ timeout: 1 });
      }
    });
  }
  test("a plan statement_timeout cancels a slow v2 statement, rolls back, and does not leak to the next statement", async () => {
    const sql = postgres(url!, { max: 1, connect_timeout: 5 });
    const run = async (query: string, extra: Record<string, unknown> = {}) => {
      const ctx = mockContext({ query, result_contract_version: 2, output_cardinality: "single", ...extra });
      ctx.context.currentUser = null as any;
      ctx.sql = sql;
      return DypaiDatabaseQueryNode.run(ctx);
    };
    const table = "dyp421_timeout";
    try {
      await sql.unsafe(`DROP TABLE IF EXISTS ${table}`);
      await sql.unsafe(`CREATE TABLE ${table}(id serial primary key, v int)`);
      await requestConfigStorage.run({ db_statement_timeout_ms: 200 } as any, async () => {
        // The write happens, then the sleep exceeds the limit: nothing persists.
        await expect(run(`WITH w AS (INSERT INTO ${table}(v) VALUES (1) RETURNING id) SELECT (SELECT id FROM w) AS id, pg_sleep(1) AS slept`))
          .rejects.toMatchObject({ code: "DB_STATEMENT_TIMEOUT", limit: 200 });
      });
      expect((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0].n).toBe(0);
      // SET LOCAL died with the transaction: the same pooled connection (max: 1) runs a longer statement fine.
      expect(await run("SELECT pg_sleep(0.3) AS slept, 42 AS n")).toMatchObject({ n: 42 });
      expect((await sql.unsafe("SHOW statement_timeout"))[0].statement_timeout).not.toBe("200ms");
    } finally {
      await sql.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
      await sql.end({ timeout: 1 });
    }
  });
});
