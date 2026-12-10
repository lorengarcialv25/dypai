import { describe, expect, test } from "bun:test";
import { DypaiDatabaseQueryNode } from "../dypai-database/actions/query";
import { DypaiDatabaseCustomQueryNode } from "../dypai-database/actions/custom_query";
import { mockContext } from "./helpers";
import { validateWorkflowQueryContracts } from "../dypai-database/query-result-contract";

test("rollback rejects v2 before any workflow node; legacy declarations still pass", () => {
  const make = (version?: number) => ({ nodes: [{ id: "prior-effect", node_type: "http_request" }, { node_type: "dypai_database", parameters: { operation: "query", result_contract_version: version, output_cardinality: "single" } }] });
  expect(() => validateWorkflowQueryContracts(make(2), "reject")).toThrow("DB_RESULT_CONTRACT_REJECTED");
  expect(() => validateWorkflowQueryContracts(make(3), "enforce")).toThrow("DB_RESULT_CONTRACT_UNSUPPORTED");
  expect(() => validateWorkflowQueryContracts(make(), "reject")).not.toThrow();
});

function fixture(input: Record<string, unknown>, count: number) {
  const ctx = mockContext({ query: "SELECT generate_series(1,150) AS n", result_contract_version: 2, ...input });
  ctx.context.currentUser = null as any;
  const queries: string[] = [];
  // Models the production handle (postgres.js pool): `unsafe` plus `begin`, which
  // hands the callback a transaction-scoped handle and records the outcome.
  const tx = {
    unsafe: async (query: string) => {
      queries.push(query);
      const cap = [...query.matchAll(/\bLIMIT (\d+)/gi)].at(-1)?.[1];
      return Array.from({ length: Math.min(count, cap ? Number(cap) : count) }, (_, i) => ({ n: i + 1 }));
    },
  };
  ctx.sql = {
    __isMockSql: true,
    unsafe: tx.unsafe,
    begin: async (fn: (db: unknown) => Promise<unknown>) => {
      queries.push("BEGIN");
      try { const out = await fn(tx); queries.push("COMMIT"); return out; }
      catch (error) { queries.push("ROLLBACK"); throw error; }
    },
  } as any;
  return { ctx, queries };
}

for (const node of [DypaiDatabaseQueryNode, DypaiDatabaseCustomQueryNode]) {
  describe(`${node.type} explicit result contract`, () => {
    test("single is an object, including across JSON/Compute serialization", async () => {
      const { ctx, queries } = fixture({ output_cardinality: "single" }, 1);
      const result = JSON.parse(JSON.stringify(await node.run(ctx)));
      expect(Array.isArray(result)).toBe(false);
      expect(result).toEqual({ n: 1 });
      // Every v2 statement, SELECT included, runs inside one transaction (review 6-sep).
      expect(queries[0]).toBe("BEGIN");
      expect(queries.at(-1)).toBe("COMMIT");
    });
    test("single rejects zero or multiple rows", async () => {
      for (const count of [0, 2]) {
        const { ctx, queries } = fixture({ output_cardinality: "single" }, count);
        await expect(node.run(ctx)).rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
        // The failed contract rolls back whatever the SELECT may have written via a function.
        expect(queries.at(-1)).toBe("ROLLBACK");
      }
    });
    test("zero_or_one returns null/object and rejects multiple rows", async () => {
      expect(await node.run(fixture({ output_cardinality: "zero_or_one" }, 0).ctx)).toBeNull();
      expect(await node.run(fixture({ output_cardinality: "zero_or_one" }, 1).ctx)).toEqual({ n: 1 });
      await expect(node.run(fixture({ output_cardinality: "zero_or_one" }, 2).ctx))
        .rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
    });
    test("many does not silently turn 150 rows into 100", async () => {
      expect(await node.run(fixture({ output_cardinality: "many" }, 150).ctx)).toHaveLength(150);
    });
    test("many detects overflow instead of returning a successful partial result", async () => {
      expect(await node.run(fixture({ output_cardinality: "many" }, 1000).ctx)).toHaveLength(1000);
      await expect(node.run(fixture({ output_cardinality: "many" }, 1001).ctx))
        .rejects.toMatchObject({ code: "DB_RESULT_LIMIT_EXCEEDED", limit: 1000 });
    });
    test("an explicit page size remains intentional pagination", async () => {
      expect(await node.run(fixture({ output_cardinality: "many", limit: 25 }, 150).ctx)).toHaveLength(25);
    });
    test("undeclared legacy output stays an array with the existing default page", async () => {
      const { ctx, queries } = fixture({ result_contract_version: undefined }, 150);
      expect(await node.run(ctx)).toHaveLength(100);
      // v1 keeps autocommit: no transaction around the statement.
      expect(queries).not.toContain("BEGIN");
    });
    test("existing explicit single/many preserve v1 even after republication", async () => {
      for (const version of [undefined, 1]) {
        expect(await node.run(fixture({ result_contract_version: version, output_cardinality: "single" }, 2).ctx)).toEqual([{ n: 1 }, { n: 2 }]);
        expect(await node.run(fixture({ result_contract_version: version, output_cardinality: "zero_or_one" }, 0).ctx)).toEqual([]);
        expect(await node.run(fixture({ result_contract_version: version, output_cardinality: "many" }, 150).ctx)).toHaveLength(100);
      }
    });
    test("unknown ABI and missing v2 cardinality fail before any SQL, including writes", async () => {
      for (const version of [null, "2", 0, 3, {}]) {
        const { ctx, queries } = fixture({ query: "INSERT INTO x VALUES (1) RETURNING id", result_contract_version: version }, 1);
        await expect(node.run(ctx)).rejects.toMatchObject({ code: "DB_RESULT_CONTRACT_UNSUPPORTED" });
        expect(queries).toEqual([]);
      }
      await expect(node.run(fixture({}, 1).ctx)).rejects.toMatchObject({ code: "DB_RESULT_CONTRACT_INVALID" });
    });
  });
}

describe("configurable row cap and transactional v2 writes", () => {
  test("the cap is a parameter (plan db_max_rows / QUERY_RESULT_V2_MAX_ROWS), default 1000", async () => {
    const { enforceQueryResultContract, boundDeclaredManySelect, resolveDeclaredQueryRowCap, executeWithDeclaredContract } = await import("../dypai-database/query-result-contract");
    const many = { result_contract_version: 2, output_cardinality: "many" };
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1 }));
    expect(resolveDeclaredQueryRowCap()).toBe(1000);
    expect(enforceQueryResultContract(many, rows(1000))).toHaveLength(1000);
    expect(() => enforceQueryResultContract(many, rows(6), 5)).toThrow("more than 5 rows");
    expect(boundDeclaredManySelect("SELECT 1", many, 100, 0, 5)).toContain("LIMIT 6 OFFSET 0");
    expect(boundDeclaredManySelect("SELECT 1", { ...many, limit: 25 }, 25, 0, 5)).toContain("LIMIT 25 OFFSET 0");
    // v1 never touches the cap: the legacy page stays whatever the node computed.
    expect(enforceQueryResultContract({ output_cardinality: "many" }, rows(1500), 5)).toHaveLength(1500);
    void executeWithDeclaredContract;
  });
  test("every v2 statement runs inside begin() and a contract failure rolls back; v1 stays autocommit", async () => {
    const { executeWithDeclaredContract } = await import("../dypai-database/query-result-contract");
    const events: string[] = [];
    const fake = {
      begin: async (fn: (tx: any) => Promise<unknown>) => {
        events.push("BEGIN");
        try { const out = await fn({ tag: "tx" }); events.push("COMMIT"); return out; }
        catch (error) { events.push("ROLLBACK"); throw error; }
      },
    } as any;
    const single = { result_contract_version: 2, output_cardinality: "single" };
    await expect(executeWithDeclaredContract(fake, single, "UPDATE T SET X = 1 RETURNING ID", async () => [{ id: 1 }, { id: 2 }]))
      .rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
    expect(events).toEqual(["BEGIN", "ROLLBACK"]);
    events.length = 0;
    expect(await executeWithDeclaredContract(fake, single, "UPDATE T SET X = 1 RETURNING ID", async (db: any) => [{ id: 1, via: db.tag }])).toEqual({ id: 1, via: "tx" });
    expect(events).toEqual(["BEGIN", "COMMIT"]);
    events.length = 0;
    // A v2 SELECT is transactional too: `SELECT volatile_fn()` can write, and the
    // contract is only checked after the rows came back (review 6-sep).
    expect(await executeWithDeclaredContract(fake, single, "SELECT 1", async (db: any) => [{ id: 1, via: db === fake ? "pool" : "tx" }])).toEqual({ id: 1, via: "tx" });
    expect(events).toEqual(["BEGIN", "COMMIT"]);
    events.length = 0;
    await expect(executeWithDeclaredContract(fake, single, "SELECT * FROM WRITE_FN()", async () => [{ id: 1 }, { id: 2 }]))
      .rejects.toMatchObject({ code: "DB_CARDINALITY_MISMATCH" });
    expect(events).toEqual(["BEGIN", "ROLLBACK"]);
    events.length = 0;
    // v1 never enters a transaction, whatever the statement.
    expect(await executeWithDeclaredContract(fake, { output_cardinality: "single" }, "UPDATE T SET X = 1", async () => [{ id: 1 }, { id: 2 }])).toHaveLength(2);
    expect(await executeWithDeclaredContract(fake, { output_cardinality: "single", result_contract_version: 1 }, "SELECT 1", async (db: any) => [{ via: db === fake ? "pool" : "tx" }])).toEqual([{ via: "pool" }]);
    expect(events).toEqual([]);
    // A connection without begin() must not silently run v2 outside a transaction.
    await expect(executeWithDeclaredContract({} as any, single, "DELETE FROM T", async () => [])).rejects.toMatchObject({ code: "DB_RESULT_CONTRACT_TRANSACTION_UNAVAILABLE" });
    await expect(executeWithDeclaredContract({} as any, single, "SELECT 1", async () => [{ id: 1 }])).rejects.toMatchObject({ code: "DB_RESULT_CONTRACT_TRANSACTION_UNAVAILABLE" });
  });
});
