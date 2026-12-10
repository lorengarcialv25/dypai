import sql from "mssql";
import { resolveSafeTcpTarget } from "../../../core/net-guard";

/**
 * Microsoft SQL speaks TDS, which Bun.SQL does not implement, so the `mssql`
 * driver is a required dependency here — the only integration node in the
 * engine that needed one added.
 */
export const createMsSqlConnection = async (config: any) => {
  // The host comes from a tenant credential: internal targets are refused.
  await resolveSafeTcpTarget(config.host, "microsoft_sql");
  const pool = new sql.ConnectionPool({
    server: config.host,
    port: Number(config.port) || 1433,
    database: config.database,
    user: config.username,
    password: config.password,
    options: {
      // Azure SQL requires encryption; on-prem servers often use a self-signed
      // certificate, hence the separate trust flag.
      encrypt: config.encrypt !== "false" && config.encrypt !== false,
      trustServerCertificate: config.trustServerCertificate === "true" || config.trustServerCertificate === true,
    },
    connectionTimeout: 10_000,
    requestTimeout: 30_000,
    pool: { max: 1, min: 0, idleTimeoutMillis: 20_000 },
  });
  await pool.connect();
  return pool;
};

/**
 * T-SQL identifiers are interpolated (they cannot be bound), so anything
 * outside the safe character set is rejected rather than escaped.
 */
export function quoteIdentifier(name: string): string {
  const n = String(name ?? "").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_@$#]*$/.test(n)) {
    throw new Error(`Invalid SQL Server identifier: "${name}".`);
  }
  return `[${n}]`;
}

/** Filter vocabulary, kept aligned with the other database nodes. */
export const MSSQL_FILTER_OPERATORS = [
  "eq", "equal",
  "neq", "not_equal",
  "gt", "gte", "lt", "lte",
  "like", "ilike",
  "is_null", "not_null",
  "in",
] as const;

export interface MsSqlFilter {
  column?: string;
  field?: string;
  operator?: string;
  value?: any;
}

/**
 * Builds a WHERE clause using named @p0, @p1… parameters — the mssql driver
 * binds by name, not position.
 */
export function buildMsSqlWhere(
  filters: MsSqlFilter[],
  startIndex = 0,
): { clause: string; params: Record<string, any> } {
  if (!Array.isArray(filters) || filters.length === 0) return { clause: "", params: {} };

  const parts: string[] = [];
  const params: Record<string, any> = {};
  let n = startIndex;

  filters.forEach((f, index) => {
    const name = f.column || f.field;
    if (!name) {
      throw new Error(
        `Filter at index ${index} is missing 'column'. Expected { column: "name", operator: "eq", value: "..." }.`,
      );
    }
    const col = quoteIdentifier(name);
    const op = (f.operator || "eq").toLowerCase();
    const bind = (value: any) => {
      const key = `p${n++}`;
      params[key] = value;
      return `@${key}`;
    };

    switch (op) {
      case "eq": case "equal": parts.push(`${col} = ${bind(f.value)}`); break;
      case "neq": case "not_equal": parts.push(`${col} <> ${bind(f.value)}`); break;
      case "gt": parts.push(`${col} > ${bind(f.value)}`); break;
      case "gte": parts.push(`${col} >= ${bind(f.value)}`); break;
      case "lt": parts.push(`${col} < ${bind(f.value)}`); break;
      case "lte": parts.push(`${col} <= ${bind(f.value)}`); break;
      case "like": case "ilike": {
        // SQL Server collations are case-insensitive by default, so LIKE covers both.
        const raw = String(f.value ?? "");
        parts.push(`${col} LIKE ${bind(raw.includes("%") ? raw : `%${raw}%`)}`);
        break;
      }
      case "is_null": parts.push(`${col} IS NULL`); break;
      case "not_null": parts.push(`${col} IS NOT NULL`); break;
      case "in": {
        const list = Array.isArray(f.value) ? f.value : String(f.value ?? "").split(",");
        if (list.length === 0) throw new Error(`Filter at index ${index} uses 'in' with an empty list.`);
        parts.push(`${col} IN (${list.map((v) => bind(v)).join(",")})`);
        break;
      }
      default:
        throw new Error(
          `Unsupported filter operator '${f.operator}'. Supported: ${MSSQL_FILTER_OPERATORS.join(", ")}.`,
        );
    }
  });

  return { clause: ` WHERE ${parts.join(" AND ")}`, params };
}
