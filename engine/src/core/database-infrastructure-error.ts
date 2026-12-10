/** Safe diagnostics for database infrastructure failures crossing Compute. */
export const DATABASE_INFRASTRUCTURE_CODES = [
  "DB_CONNECTION_LIMIT", "DB_CONNECTION_UNAVAILABLE", "DB_POOL_TIMEOUT",
] as const;
export type DatabaseInfrastructureCode = typeof DATABASE_INFRASTRUCTURE_CODES[number];
const operations = ["query", "select", "insert", "update", "delete"];
export type DatabaseInfrastructureCause = {
  code: DatabaseInfrastructureCode;
  origin: "infrastructure";
  helper: "db";
  operation: string;
  invocation_id?: string;
};

/** Copy only known fields; never persist raw SQL, DSNs or driver diagnostics. */
export function databaseInfrastructureCause(value: unknown): DatabaseInfrastructureCause | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as Record<string, unknown>;
  if (!DATABASE_INFRASTRUCTURE_CODES.includes(v.code as DatabaseInfrastructureCode)
    || v.origin !== "infrastructure" || v.helper !== "db"
    || typeof v.operation !== "string" || !operations.includes(v.operation)) return;
  return {
    code: v.code as DatabaseInfrastructureCode, origin: "infrastructure", helper: "db", operation: v.operation,
    ...(typeof v.invocation_id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v.invocation_id)
      ? { invocation_id: v.invocation_id } : {}),
  };
}

export function databaseInfrastructureResponse(error: unknown, operation: string, invocationId: string) {
  if (!error || typeof error !== "object") return;
  const driver = error as { code?: unknown; message?: unknown };
  let code: DatabaseInfrastructureCode;
  // PgBouncer may forward the SQLSTATE or report a protocol error with the
  // cached login failure. Do not classify arbitrary SQL/user errors by text.
  if (driver.code === "53300" || (driver.code === "08P01" && typeof driver.message === "string"
    && /^(?:server login has been failing, cached error: )?too many connections for database\b/i.test(driver.message))) {
    code = "DB_CONNECTION_LIMIT";
  } else if (driver.code === "DB_POOL_TIMEOUT") {
    code = "DB_POOL_TIMEOUT";
  } else if (["CONNECT_TIMEOUT", "CONNECTION_CLOSED", "CONNECTION_ENDED", "57P03", "08001", "08006"].includes(String(driver.code))) {
    code = "DB_CONNECTION_UNAVAILABLE";
  } else return;
  const cause = databaseInfrastructureCause({code, origin:"infrastructure", helper:"db", operation, invocation_id:invocationId});
  if (!cause) return;
  const messages = {
    DB_CONNECTION_LIMIT: "Database connection capacity exhausted. This is a platform infrastructure failure; check database and pool limits.",
    DB_POOL_TIMEOUT: "Timed out acquiring a database connection. Check platform pool capacity and waiting queries.",
    DB_CONNECTION_UNAVAILABLE: "Database connection unavailable. Check platform database and pool health.",
  };
  // A transient database failure does not make replaying the entire workflow safe.
  return { error: messages[code], ...cause, retryable: false as const };
}
