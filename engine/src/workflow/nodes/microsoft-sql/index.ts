import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import {
  createMsSqlConnection, buildMsSqlWhere, quoteIdentifier, MSSQL_FILTER_OPERATORS,
} from "./utils";

// ─── Credentials ─────────────────────────────────────────────────

export const MsSqlCredentials = defineCredentials({
  name: "microsoft_sql",
  display_name: "Microsoft SQL Server",
  description: "Connection details for SQL Server or Azure SQL.",
  icon: "lucide:database",
  logo_url: "https://static.dypai.es/icons/microsoft-sql.png?v=20260812",
  schema_json: {
    properties: [
      { name: "host", displayName: "Server", type: "string", required: true, placeholder: "sql.empresa.com" },
      { name: "port", displayName: "Port", type: "number", required: false, description: "Defaults to 1433.", placeholder: "1433" },
      { name: "database", displayName: "Database", type: "string", required: true, placeholder: "produccion" },
      { name: "username", displayName: "User", type: "string", required: true, placeholder: "app_user" },
      { name: "password", displayName: "Password", type: "string", required: true, placeholder: "••••••••" },
      { name: "encrypt", displayName: "Encrypt", type: "string", required: false, description: "\"true\" (default) or \"false\". Azure SQL requires true." },
      { name: "trustServerCertificate", displayName: "Trust Server Certificate", type: "string", required: false, description: "\"true\" for on-prem servers with a self-signed certificate." },
    ],
  },
});

// ─── Node Definition ─────────────────────────────────────────────

const OPS_WITH_TABLE = ["select", "insert", "update", "delete"];
const OPS_WITH_FILTERS = ["select", "update", "delete"];

export const MsSqlNode = defineNode({
  type: "microsoft_sql",
  displayName: "Microsoft SQL Server",
  description: "Query and modify a Microsoft SQL Server or Azure SQL database.",
  icon: "https://static.dypai.es/icons/microsoft-sql.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/microsoft-sql.png?v=20260812",
  color: "#CC2927",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "microsoft_sql", required: true },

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
      description: "Use @name placeholders together with Parameters. Never concatenate values into the string.",
      displayOptions: { show: { operation: ["query", "execute"] } },
    },
    {
      name: "params",
      displayName: "Parameters",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Named values for the @placeholders, e.g. {"id":7}.',
      displayOptions: { show: { operation: ["query", "execute"] } },
    },
    {
      name: "schema_name",
      displayName: "Schema",
      type: "string",
      default: "dbo",
      required: false,
      displayOptions: { show: { operation: OPS_WITH_TABLE } },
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
      description: `Conditions as { column, operator, value }. Operators: ${MSSQL_FILTER_OPERATORS.join(", ")}.`,
      displayOptions: { show: { operation: OPS_WITH_FILTERS } },
    },
    {
      name: "data",
      displayName: "Data",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Column-value object.",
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
      throw new Error("SQL Server credential is incomplete — server, database and user are required.");
    }

    const pool = await createMsSqlConnection(creds);

    const run = async (statement: string, params: Record<string, any> = {}) => {
      const request = pool.request();
      for (const [key, value] of Object.entries(params)) request.input(key, value);
      const result = await request.query(statement);
      return result.recordset ?? [];
    };

    const parseData = () => (typeof i.data === "string" ? JSON.parse(i.data) : i.data);
    const table = () => `${quoteIdentifier(i.schema_name || "dbo")}.${quoteIdentifier(i.table_name)}`;

    try {
      switch (operation) {
        case "query":
        case "execute": {
          const params = typeof i.params === "string" ? JSON.parse(i.params) : i.params;
          return await run(i.query, params && typeof params === "object" ? params : {});
        }

        case "select": {
          const { clause, params } = buildMsSqlWhere(i.filters || []);
          const limit = Number(i.limit ?? 100);
          const offset = Number(i.offset ?? 0);
          if (!Number.isInteger(limit) || !Number.isInteger(offset) || limit < 0 || offset < 0) {
            throw new Error("'limit' and 'offset' must be non-negative integers.");
          }
          // T-SQL has no LIMIT; OFFSET/FETCH requires an ORDER BY, so one is
          // always emitted — falling back to the first column when unspecified.
          const order = i.sort_by
            ? `${quoteIdentifier(i.sort_by)} ${i.order === "DESC" ? "DESC" : "ASC"}`
            : "(SELECT NULL)";
          return await run(
            `SELECT * FROM ${table()}${clause} ORDER BY ${order} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
            params,
          );
        }

        case "insert": {
          const data = parseData();
          if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
            throw new Error("'data' must be a non-empty object of column-value pairs.");
          }
          const columns = Object.keys(data);
          const params: Record<string, any> = {};
          columns.forEach((c, idx) => { params[`v${idx}`] = data[c]; });
          // OUTPUT INSERTED.* is T-SQL's RETURNING.
          return await run(
            `INSERT INTO ${table()} (${columns.map(quoteIdentifier).join(",")}) OUTPUT INSERTED.* VALUES (${columns.map((_, idx) => `@v${idx}`).join(",")})`,
            params,
          );
        }

        case "update": {
          const data = parseData();
          if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
            throw new Error("'data' must be a non-empty object of column-value pairs.");
          }
          const columns = Object.keys(data);
          const setParams: Record<string, any> = {};
          const setClause = columns.map((c, idx) => {
            setParams[`v${idx}`] = data[c];
            return `${quoteIdentifier(c)} = @v${idx}`;
          }).join(", ");
          // WHERE binds continue past the SET binds so names never collide.
          const { clause, params } = buildMsSqlWhere(i.filters || [], columns.length);
          return await run(
            `UPDATE ${table()} SET ${setClause} OUTPUT INSERTED.*${clause}`,
            { ...setParams, ...params },
          );
        }

        case "delete": {
          const { clause, params } = buildMsSqlWhere(i.filters || []);
          return await run(`DELETE FROM ${table()} OUTPUT DELETED.*${clause}`, params);
        }

        default:
          throw new Error(`Unknown operation: ${operation}`);
      }
    } finally {
      await pool.close();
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
      if (first && !["select", "with", "exec", "sp_help"].includes(first)) {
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
      const allowed = new Set<string>(MSSQL_FILTER_OPERATORS as readonly string[]);
      params.filters.forEach((f: any, idx: number) => {
        if (!f?.column && !f?.field) {
          issues.push({ error: "invalid_parameter", detail: `Filter at index ${idx} is missing 'column'.` });
          return;
        }
        const op = f.operator || "eq";
        if (!allowed.has(op)) {
          issues.push({
            error: "invalid_parameter",
            detail: `Filter at index ${idx} uses unsupported operator '${op}'. Supported: ${MSSQL_FILTER_OPERATORS.join(", ")}.`,
          });
        }
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("ECONNREFUSED") || msg.includes("ESOCKET")) {
      return "Cannot reach the SQL Server. Check the server name, port and that TCP/IP is enabled.";
    }
    if (msg.includes("ETIMEOUT") || msg.includes("timeout")) return "Connection to SQL Server timed out.";
    if (msg.includes("Login failed")) return "SQL Server rejected the credentials. Check user and password.";
    if (msg.includes("Cannot open database")) return "That database does not exist, or the user cannot access it.";
    if (msg.includes("Invalid object name")) return "Table not found. Check the schema and table name (default schema is dbo).";
    if (msg.includes("Invalid column name")) return "A column in 'data' or a filter does not exist in the table.";
    if (msg.includes("self signed certificate") || msg.includes("self-signed")) {
      return "The server's TLS certificate is self-signed. Set Trust Server Certificate to \"true\" in the credential.";
    }
    if (msg.includes("Violation of PRIMARY KEY") || msg.includes("UNIQUE KEY")) {
      return "Unique constraint violation — a row with that key already exists.";
    }
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    schema: input.schema_name || "dbo",
    table: input.table_name,
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
