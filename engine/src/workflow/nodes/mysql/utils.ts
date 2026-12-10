import { SQL } from "bun";
import { resolveSafeTcpTarget } from "../../../core/net-guard";

/**
 * MySQL support ships with Bun.SQL, so no extra driver dependency is needed —
 * which keeps the engine in line with the "no external SDKs" rule in
 * dypai-node-standard.txt.
 */
export const createMySqlConnection = async (config: any) => {
  const { host, port, database, username, password, ssl } = config;
  // The host comes from a tenant credential: internal targets are refused.
  await resolveSafeTcpTarget(host, "mysql");
  const url = new URL(`mysql://${host}`);
  url.port = String(port || 3306);
  url.pathname = `/${database}`;
  url.username = encodeURIComponent(username ?? "");
  url.password = encodeURIComponent(password ?? "");

  return new SQL(url.toString(), {
    max: 1,
    idleTimeout: 20,
    connectionTimeout: 10,
    tls: ssl === "disabled" ? false : true,
  });
};

/**
 * MySQL identifiers cannot be bound as parameters, so they are interpolated.
 * Anything outside the safe character set is rejected rather than escaped —
 * an allowlist has no bypasses, unlike backtick-doubling.
 */
export function quoteIdentifier(name: string): string {
  const n = String(name ?? "").trim();
  if (!/^[A-Za-z0-9_$]+$/.test(n)) {
    throw new Error(`Invalid MySQL identifier: "${name}". Only letters, digits, _ and $ are allowed.`);
  }
  return `\`${n}\``;
}

/** Filter vocabulary, kept aligned with dypai_database and the supabase node. */
export const MYSQL_FILTER_OPERATORS = [
  "eq", "equal",
  "neq", "not_equal",
  "gt", "gte", "lt", "lte",
  "like", "ilike",
  "is_null", "not_null",
  "in",
] as const;

export interface MySqlFilter {
  column?: string;
  field?: string;
  operator?: string;
  value?: any;
}

/**
 * Builds a parameterised WHERE clause. Values always travel as binds; only the
 * column name is interpolated, and only after quoteIdentifier validates it.
 */
export function buildMySqlWhere(filters: MySqlFilter[]): { clause: string; values: any[] } {
  if (!Array.isArray(filters) || filters.length === 0) return { clause: "", values: [] };

  const parts: string[] = [];
  const values: any[] = [];

  filters.forEach((f, index) => {
    const name = f.column || f.field;
    if (!name) {
      throw new Error(
        `Filter at index ${index} is missing 'column'. Expected { column: "name", operator: "eq", value: "..." }.`,
      );
    }
    const col = quoteIdentifier(name);
    const op = (f.operator || "eq").toLowerCase();

    switch (op) {
      case "eq": case "equal": parts.push(`${col} = ?`); values.push(f.value); break;
      case "neq": case "not_equal": parts.push(`${col} != ?`); values.push(f.value); break;
      case "gt": parts.push(`${col} > ?`); values.push(f.value); break;
      case "gte": parts.push(`${col} >= ?`); values.push(f.value); break;
      case "lt": parts.push(`${col} < ?`); values.push(f.value); break;
      case "lte": parts.push(`${col} <= ?`); values.push(f.value); break;
      case "like": case "ilike": {
        // MySQL's default collations are case-insensitive, so LIKE covers both.
        const raw = String(f.value ?? "");
        parts.push(`${col} LIKE ?`);
        values.push(raw.includes("%") ? raw : `%${raw}%`);
        break;
      }
      case "is_null": parts.push(`${col} IS NULL`); break;
      case "not_null": parts.push(`${col} IS NOT NULL`); break;
      case "in": {
        const list = Array.isArray(f.value) ? f.value : String(f.value ?? "").split(",");
        if (list.length === 0) throw new Error(`Filter at index ${index} uses 'in' with an empty list.`);
        parts.push(`${col} IN (${list.map(() => "?").join(",")})`);
        values.push(...list);
        break;
      }
      default:
        throw new Error(
          `Unsupported filter operator '${f.operator}'. Supported: ${MYSQL_FILTER_OPERATORS.join(", ")}.`,
        );
    }
  });

  return { clause: ` WHERE ${parts.join(" AND ")}`, values };
}
