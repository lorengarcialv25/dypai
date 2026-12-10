import { describe, expect, test } from "bun:test";
import { requestConfigStorage } from "../../../core/db";
import { executeWithDeclaredContract, resolveDeclaredStatementTimeoutMs } from "../dypai-database/query-result-contract";

// DYP-421: statement_timeout per plan, SET LOCAL inside the v2 transaction only.
function fakeSql() {
  const statements: string[] = [];
  const tx = { unsafe: async (q: string) => { statements.push(q); return []; } };
  const sql = {
    unsafe: tx.unsafe,
    begin: async (fn: (t: any) => Promise<unknown>) => { statements.push("BEGIN"); try { const out = await fn(tx); statements.push("COMMIT"); return out; } catch (e) { statements.push("ROLLBACK"); throw e; } },
  } as any;
  return { sql, statements };
}
const v2 = { result_contract_version: 2, output_cardinality: "single" };
const withConfig = <T,>(cfg: Record<string, unknown>, fn: () => Promise<T>) => requestConfigStorage.run(cfg as any, fn);

describe("resolveDeclaredStatementTimeoutMs", () => {
  test("null when neither the plan nor the env set a timeout", async () => {
    expect(resolveDeclaredStatementTimeoutMs()).toBeNull();
    await withConfig({ db_statement_timeout_ms: null }, async () => expect(resolveDeclaredStatementTimeoutMs()).toBeNull());
  });
  test("the plan value wins, clamped to [100, 600000] and to the plan's workflow budget", async () => {
    await withConfig({ db_statement_timeout_ms: 8000 }, async () => expect(resolveDeclaredStatementTimeoutMs()).toBe(8000));
    await withConfig({ db_statement_timeout_ms: 10 }, async () => expect(resolveDeclaredStatementTimeoutMs()).toBe(100));
    await withConfig({ db_statement_timeout_ms: 900000, workflow_timeout_seconds: 30 }, async () => expect(resolveDeclaredStatementTimeoutMs()).toBe(30000));
  });
});

describe("executeWithDeclaredContract statement timeout", () => {
  test("v2 sets the timeout inside the transaction; the SET is scoped by the transaction itself", async () => {
    const { sql, statements } = fakeSql();
    await withConfig({ db_statement_timeout_ms: 250 }, () =>
      executeWithDeclaredContract(sql, v2, "SELECT 1", async (db: any) => db.unsafe("SELECT 1").then(() => [{ n: 1 }])));
    expect(statements).toEqual(["BEGIN", "SET LOCAL statement_timeout = '250ms'", "SELECT 1", "COMMIT"]);
  });
  test("v2 without a configured timeout issues no SET; v1 never does", async () => {
    const a = fakeSql();
    await executeWithDeclaredContract(a.sql, v2, "SELECT 1", async (db: any) => db.unsafe("SELECT 1").then(() => [{ n: 1 }]));
    expect(a.statements).toEqual(["BEGIN", "SELECT 1", "COMMIT"]);
    const b = fakeSql();
    await withConfig({ db_statement_timeout_ms: 250 }, () =>
      executeWithDeclaredContract(b.sql, { output_cardinality: "single" }, "SELECT 1", async (db: any) => db.unsafe("SELECT 1").then(() => [{ n: 1 }])));
    expect(b.statements).toEqual(["SELECT 1"]);
  });
  test("PostgreSQL 57014 under a configured timeout becomes DB_STATEMENT_TIMEOUT and the transaction rolls back", async () => {
    const { sql, statements } = fakeSql();
    const pgError = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    await expect(withConfig({ db_statement_timeout_ms: 250 }, () =>
      executeWithDeclaredContract(sql, v2, "SELECT pg_sleep(1)", async () => { throw pgError; })))
      .rejects.toMatchObject({ code: "DB_STATEMENT_TIMEOUT", limit: 250 });
    expect(statements.at(-1)).toBe("ROLLBACK");
    // Any other error keeps its own code (not relabelled).
    const other = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    await expect(withConfig({ db_statement_timeout_ms: 250 }, () =>
      executeWithDeclaredContract(sql, v2, "SELECT 1", async () => { throw other; })))
      .rejects.toMatchObject({ code: "42P01" });
  });
});
