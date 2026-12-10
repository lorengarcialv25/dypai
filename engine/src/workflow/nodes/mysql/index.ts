import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { createMySqlConnection, buildMySqlWhere, quoteIdentifier, MYSQL_FILTER_OPERATORS } from "./utils";

// ─── Credentials ─────────────────────────────────────────────────

export const MySqlCredentials = defineCredentials({
  name: "mysql",
  display_name: "MySQL",
  description: "Connection details for a MySQL or MariaDB database.",
  icon: "lucide:database",
  logo_url: "https://static.dypai.es/icons/mysql.png?v=20260812",
  schema_json: {
    properties: [
      { name: "host", displayName: "Host", type: "string", required: true, placeholder: "db.empresa.com" },
      { name: "port", displayName: "Port", type: "number", required: false, description: "Defaults to 3306.", placeholder: "3306" },
      { name: "database", displayName: "Database", type: "string", required: true, placeholder: "produccion" },
      { name: "username", displayName: "User", type: "string", required: true, placeholder: "app_user" },
      { name: "password", displayName: "Password", type: "string", required: true, placeholder: "••••••••" },
      { name: "ssl", displayName: "SSL", type: "string", required: false, description: "required, preferred (default) or disabled.", placeholder: "preferred" },
    ],
  },
});

// ─── Node Definition ─────────────────────────────────────────────

const OPS_WITH_TABLE = ["select", "insert", "update", "delete"];
const OPS_WITH_FILTERS = ["select", "update", "delete"];

export const MySqlNode = defineNode({
  type: "mysql",
  displayName: "MySQL",
  description: "Query and modify a MySQL or MariaDB database.",
  icon: "https://static.dypai.es/icons/mysql.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/mysql.png?v=20260812",
  color: "#00758F",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "mysql", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Query (SELECT)", value: "query" },
        { name: "Execute (any statement)", value: "execute" },
        { name: "Select Rows", value: "select" },
        { name: "Insert", value: "insert" },
        { name: "Update", value: "update" },
        { name: "Delete", value: "delete" },
      ],
      default: "query",
      required: true,
    },
    {
      name: "query",
      displayName: "SQL",
      type: "string",
      required: true,
      renderMode: "raw",
      typeOptions: { widget: "code_editor", language: "sql", rows: 8 },
      description: "Use ? placeholders together with Parameters. Never concatenate values into the string.",
      displayOptions: { show: { operation: ["query", "execute"] } },
    },
    {
      name: "params",
      displayName: "Parameters",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Array of values bound to the ? placeholders, in order.",
      displayOptions: { show: { operation: ["query", "execute"] } },
    },
    {
      name: "table_name",
      displayName: "Table",
      type: "string",
      required: true,
      displayOptions: { show: { operation: OPS_WITH_TABLE } },
    },
    {
      name: "filters",
      displayName: "Filters",
      type: "filter_list",
      default: [],
      required: false,
      typeOptions: { widget: "filter_builder" },
      description: `Conditions as { column, operator, value }. Operators: ${MYSQL_FILTER_OPERATORS.join(", ")}.`,
      displayOptions: { show: { operation: OPS_WITH_FILTERS } },
    },
    {
      name: "data",
      displayName: "Data",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Column-value object, or an array of objects for a bulk insert.",
      displayOptions: { show: { operation: ["insert", "update"] } },
    },
    {
      name: "sort_by",
      displayName: "Sort By",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["select"] } },
    },
    {
      name: "order",
      displayName: "Direction",
      type: "options",
      options: [
        { name: "Ascending", value: "ASC" },
        { name: "Descending", value: "DESC" },
      ],
      default: "ASC",
      displayOptions: { show: { operation: ["select"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 100,
      displayOptions: { show: { operation: ["select"] } },
    },
    {
      name: "offset",
      displayName: "Offset",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["select"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};

    if (!creds.host || !creds.database || !creds.username) {
      throw new Error("MySQL credential is incomplete — host, database and user are required.");
    }

    const sql = await createMySqlConnection(creds);

    const parseData = () => (typeof i.data === "string" ? JSON.parse(i.data) : i.data);

    try {
      switch (operation) {
        case "query":
        case "execute": {
          const params = typeof i.params === "string" ? JSON.parse(i.params) : i.params;
          const values = Array.isArray(params) ? params : params ? [params] : [];
          return await sql.unsafe(i.query, values);
        }

        case "select": {
          const table = quoteIdentifier(i.table_name);
          const { clause, values } = buildMySqlWhere(i.filters || []);
          // Identifiers cannot be bound, so they go through quoteIdentifier,
          // which rejects anything outside [A-Za-z0-9_$].
          const order = i.sort_by
            ? ` ORDER BY ${quoteIdentifier(i.sort_by)} ${i.order === "DESC" ? "DESC" : "ASC"}`
            : "";
          const limit = Number(i.limit ?? 100);
          const offset = Number(i.offset ?? 0);
          if (!Number.isInteger(limit) || !Number.isInteger(offset) || limit < 0 || offset < 0) {
            throw new Error("'limit' and 'offset' must be non-negative integers.");
          }
          return await sql.unsafe(
            `SELECT * FROM ${table}${clause}${order} LIMIT ${limit} OFFSET ${offset}`,
            values,
          );
        }

        case "insert": {
          const data = parseData();
          const rows = Array.isArray(data) ? data : [data];
          if (rows.length === 0 || !rows[0] || typeof rows[0] !== "object") {
            throw new Error("'data' must be an object, or a non-empty array of objects.");
          }
          const columns = Object.keys(rows[0]);
          if (columns.length === 0) throw new Error("'data' has no columns to insert.");

          const placeholders = rows.map(() => `(${columns.map(() => "?").join(",")})`).join(",");
          const values = rows.flatMap((r: any) => columns.map((c) => r[c] ?? null));
          return await sql.unsafe(
            `INSERT INTO ${quoteIdentifier(i.table_name)} (${columns.map(quoteIdentifier).join(",")}) VALUES ${placeholders}`,
            values,
          );
        }

        case "update": {
          const data = parseData();
          if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
            throw new Error("'data' must be a non-empty object of column-value pairs.");
          }
          const columns = Object.keys(data);
          const setClause = columns.map((c) => `${quoteIdentifier(c)} = ?`).join(", ");
          const { clause, values: whereValues } = buildMySqlWhere(i.filters || []);
          return await sql.unsafe(
            `UPDATE ${quoteIdentifier(i.table_name)} SET ${setClause}${clause}`,
            [...columns.map((c) => data[c] ?? null), ...whereValues],
          );
        }

        case "delete": {
          const { clause, values } = buildMySqlWhere(i.filters || []);
          return await sql.unsafe(`DELETE FROM ${quoteIdentifier(i.table_name)}${clause}`, values);
        }

        default:
          throw new Error(`Unknown operation: ${operation}`);
      }
    } finally {
      await sql.end();
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (["update", "delete"].includes(params.operation)) {
      const f = params.filters;
      if (!Array.isArray(f) || f.length === 0) {
        issues.push({
          error: "parameter_missing",
          detail: `'${params.operation}' without filters would affect EVERY row in the table. Add at least one filter.`,
        });
      }
    }

    if (params.operation === "query" && typeof params.query === "string" && params.query.trim()) {
      const first = params.query.trim().split(/\s+/)[0].toLowerCase();
      if (first && !["select", "with", "show", "describe", "explain"].includes(first)) {
        issues.push({
          error: "invalid_parameter",
          detail: `'query' is for read statements; '${first.toUpperCase()}' should use the Execute operation instead.`,
        });
      }
    }

    for (const field of ["data", "params"]) {
      const raw = params[field];
      if (typeof raw === "string" && raw.trim()) {
        try {
          JSON.parse(raw);
        } catch {
          issues.push({ error: "invalid_parameter", detail: `'${field}' is not valid JSON.` });
        }
      }
    }

    if (Array.isArray(params.filters)) {
      const allowed = new Set<string>(MYSQL_FILTER_OPERATORS as readonly string[]);
      params.filters.forEach((f: any, idx: number) => {
        if (!f?.column && !f?.field) {
          issues.push({ error: "invalid_parameter", detail: `Filter at index ${idx} is missing 'column'.` });
          return;
        }
        const op = f.operator || "eq";
        if (!allowed.has(op)) {
          issues.push({
            error: "invalid_parameter",
            detail: `Filter at index ${idx} uses unsupported operator '${op}'. Supported: ${MYSQL_FILTER_OPERATORS.join(", ")}.`,
          });
        }
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("ECONNREFUSED")) return "Cannot reach the MySQL server. Check host, port and firewall rules.";
    if (msg.includes("ETIMEDOUT")) return "Connection to MySQL timed out. Check that the host is reachable from DYPAI.";
    if (msg.includes("ER_ACCESS_DENIED") || msg.includes("Access denied")) return "MySQL rejected the credentials. Check user and password.";
    if (msg.includes("ER_BAD_DB_ERROR") || msg.includes("Unknown database")) return "That database does not exist on the server.";
    if (msg.includes("ER_NO_SUCH_TABLE") || msg.includes("doesn't exist")) return "Table not found. Check the table name.";
    if (msg.includes("ER_DUP_ENTRY") || msg.includes("Duplicate entry")) return "Unique constraint violation — a row with that key already exists.";
    if (msg.includes("ER_NO_REFERENCED_ROW")) return "Foreign key violation — the referenced row does not exist.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    table: input.table_name,
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
