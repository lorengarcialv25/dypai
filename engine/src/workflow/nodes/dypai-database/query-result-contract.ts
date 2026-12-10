import type { Sql } from "postgres";
import { getSettings } from "../../../core/config";
import { requestConfigStorage } from "../../../core/db";

/** Opt-in ABI. Absence (including old explicit cardinality) ALWAYS means v1. */
export const DEFAULT_MAX_DECLARED_QUERY_ROWS = 1000;
/** @deprecated use resolveDeclaredQueryRowCap(); kept for callers pinned to the default. */
export const MAX_DECLARED_QUERY_ROWS = DEFAULT_MAX_DECLARED_QUERY_ROWS;

/**
 * Row ceiling for v2 `many`: the project's plan `db_max_rows` when configured,
 * else QUERY_RESULT_V2_MAX_ROWS (default 1000). Same role as Supabase's
 * per-project `max_rows`. v1 keeps its historical page of 100 and never reads this.
 */
export function resolveDeclaredQueryRowCap(): number {
  const fromPlan = requestConfigStorage.getStore()?.db_max_rows;
  const cap = Number.isInteger(fromPlan) && (fromPlan as number) > 0
    ? (fromPlan as number)
    : getSettings().QUERY_RESULT_V2_MAX_ROWS;
  return Math.min(Math.max(cap, 1), 100000);
}

/**
 * statement_timeout for ONE v2 statement, applied with SET LOCAL inside its
 * transaction (pooling-safe, unlike a startup parameter). Policy: the plan's
 * `db_statement_timeout_ms`, else QUERY_RESULT_V2_STATEMENT_TIMEOUT_MS (0 =
 * off), never longer than the plan's workflow budget. null = do not set.
 * v1 never reads this (DYP-421).
 */
export function resolveDeclaredStatementTimeoutMs(): number | null {
  const store = requestConfigStorage.getStore();
  const fromPlan = store?.db_statement_timeout_ms;
  const policy = Number.isInteger(fromPlan) && (fromPlan as number) > 0
    ? (fromPlan as number)
    : getSettings().QUERY_RESULT_V2_STATEMENT_TIMEOUT_MS;
  if (!Number.isInteger(policy) || policy <= 0) return null;
  const runBudgetMs = Number(store?.workflow_timeout_seconds) > 0
    ? Number(store?.workflow_timeout_seconds) * 1000
    : Infinity;
  return Math.min(Math.max(policy, 100), 600000, runBudgetMs);
}

/** postgres.js surfaces PostgreSQL's query_canceled as code 57014. */
function isStatementTimeoutError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "57014";
}

export function validateWorkflowQueryContracts(definition: { nodes?: any[] }, mode: "enforce" | "reject") {
  for (const node of definition.nodes || []) {
    if ((node.node_type ?? node.type) !== "dypai_database") continue;
    const input = node.parameters || node;
    if (!["query", "custom_query"].includes(input.operation)) continue;
    declaredQueryCardinality(input);
    if (input.result_contract_version === 2 && mode === "reject") {
      throw Object.assign(new Error("DB_RESULT_CONTRACT_REJECTED: v2 queries are temporarily disabled; no workflow nodes were executed."), { code: "DB_RESULT_CONTRACT_REJECTED" });
    }
  }
}

export function declaredQueryCardinality(input: Record<string, unknown>) {
  const version = input.result_contract_version;
  if (version !== undefined && version !== 1 && version !== 2) {
    throw Object.assign(new Error("DB_RESULT_CONTRACT_UNSUPPORTED: supported versions are 1 and 2."), { code: "DB_RESULT_CONTRACT_UNSUPPORTED" });
  }
  if (version !== 2) return undefined;
  const value = input.output_cardinality ?? input.outputCardinality;
  if (value !== "single" && value !== "zero_or_one" && value !== "many") {
    throw Object.assign(new Error("DB_RESULT_CONTRACT_INVALID: v2 requires single, zero_or_one or many."), { code: "DB_RESULT_CONTRACT_INVALID" });
  }
  for (const field of ["limit", "offset"]) {
    if (input[field] !== undefined && !Number.isInteger(Number(input[field]))) {
      throw Object.assign(new Error("DB_RESULT_CONTRACT_INVALID: pagination must use integers."), { code: "DB_RESULT_CONTRACT_INVALID" });
    }
  }
  return value;
}

export class QueryResultContractError extends Error {
  constructor(
    public readonly code: "DB_CARDINALITY_MISMATCH" | "DB_RESULT_LIMIT_EXCEEDED",
    message: string,
    public readonly returnedRows: number,
    public readonly limit?: number,
  ) {
    super(message);
    this.name = "QueryResultContractError";
  }
}

export function enforceQueryResultContract(input: Record<string, unknown>, rows: any[], cap: number = resolveDeclaredQueryRowCap()) {
  const cardinality = declaredQueryCardinality(input);
  if (cardinality === "many" && rows.length > cap) {
    throw new QueryResultContractError(
      "DB_RESULT_LIMIT_EXCEEDED",
      `DB_RESULT_LIMIT_EXCEEDED: query returned more than ${cap} rows. Use explicit SQL pagination; no partial result was returned.`,
      rows.length,
      cap,
    );
  }
  if (cardinality === "single" || cardinality === "zero_or_one") {
    if (rows.length > 1 || (cardinality === "single" && rows.length === 0)) {
      throw new QueryResultContractError(
        "DB_CARDINALITY_MISMATCH",
        `DB_CARDINALITY_MISMATCH: ${cardinality} expected ${cardinality === "single" ? "exactly one row" : "at most one row"}, received ${rows.length}.`,
        rows.length,
      );
    }
    return rows[0] ?? null;
  }
  return rows;
}

/** Keep the author's SQL LIMIT inside the query; the outer sentinel detects overflow. */
export function boundDeclaredManySelect(query: string, input: Record<string, unknown>, limit: number, offset: number, rowCap: number = resolveDeclaredQueryRowCap()) {
  const cap = input.limit == null ? rowCap + 1 : limit;
  const body = query.trim().replace(/;$/, "");
  return `SELECT * FROM (\n${body}\n) AS "__dypai_query_result" LIMIT ${cap} OFFSET ${offset}`;
}

/**
 * Runs EVERY declared (v2) statement inside ONE transaction, so a contract
 * failure (DB_CARDINALITY_MISMATCH / DB_RESULT_LIMIT_EXCEEDED) rolls back
 * whatever the statement wrote, exactly like PostgREST's singular response and
 * max-affected (`SQL.condemn`). The statement's first keyword is not evidence
 * of read-only: `SELECT create_order(...)` invokes a VOLATILE function that
 * writes (PostgreSQL xfunc-volatility), and the contract is only checked after
 * the rows came back, so a SELECT-only shortcut would have committed the write
 * before failing (review 6-sep). v1 keeps the historical autocommit path.
 */
export async function executeWithDeclaredContract(
  sql: Sql,
  input: Record<string, unknown>,
  _queryUpper: string,
  execute: (db: Sql) => Promise<any[]>,
) {
  const cardinality = declaredQueryCardinality(input);
  if (cardinality === undefined) {
    return enforceQueryResultContract(input, await execute(sql));
  }
  if (typeof (sql as { begin?: unknown }).begin !== "function") {
    throw Object.assign(
      new Error("DB_RESULT_CONTRACT_TRANSACTION_UNAVAILABLE: a v2 query requires a transactional connection; no statement was executed."),
      { code: "DB_RESULT_CONTRACT_TRANSACTION_UNAVAILABLE" },
    );
  }
  const timeoutMs = resolveDeclaredStatementTimeoutMs();
  // Throwing inside `begin` issues ROLLBACK; postgres.js re-throws the same error.
  return sql.begin(async (tx) => {
    const db = tx as unknown as Sql;
    // SET LOCAL lives and dies with this transaction: nothing leaks to the next
    // borrower of the pooled connection. `timeoutMs` is an integer we computed.
    if (timeoutMs != null) await db.unsafe(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
    let rows: any[];
    try {
      rows = await execute(db);
    } catch (error) {
      if (timeoutMs != null && isStatementTimeoutError(error)) {
        throw Object.assign(
          new Error(`DB_STATEMENT_TIMEOUT: the statement exceeded the ${timeoutMs} ms limit of this plan and was rolled back. Narrow the query or paginate.`),
          { code: "DB_STATEMENT_TIMEOUT", limit: timeoutMs, cause: error },
        );
      }
      throw error;
    }
    return enforceQueryResultContract(input, rows);
  });
}
