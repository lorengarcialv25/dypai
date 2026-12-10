import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { createExternalPostgresConnection } from "./utils";
import { buildWhereClause, getTableRef, FILTER_OPERATORS } from "../dypai-database/utils";
import { processRuntimePlaceholders } from "../../sql/placeholders";
import { typeBindValuesAuto } from "../../sql/typed-binds";

// ─── Credentials ─────────────────────────────────────────────────

export const PostgresCredentials = defineCredentials({
  name: "postgresql",
  display_name: "PostgreSQL",
  description: "Connection details for an external PostgreSQL database.",
  icon: "lucide:database",
  logo_url: "https://static.dypai.es/icons/postgresql.svg",
  schema_json: {
    properties: [
      { name: "host", displayName: "Host", type: "string", required: true, description: "Hostname or IP of the server.", placeholder: "db.empresa.com" },
      { name: "port", displayName: "Port", type: "number", required: false, description: "Defaults to 5432.", placeholder: "5432" },
      { name: "database", displayName: "Database", type: "string", required: true, placeholder: "produccion" },
      { name: "username", displayName: "User", type: "string", required: true, placeholder: "app_user" },
      { name: "password", displayName: "Password", type: "string", required: true, placeholder: "••••••••" },
      { name: "ssl", displayName: "SSL", type: "string", required: false, description: "required (default), preferred, or disabled.", placeholder: "required" },
    ],
  },
});

// ─── Node Definition ─────────────────────────────────────────────

const OPS_WITH_TABLE = ["select", "insert", "update", "delete"];
const OPS_WITH_FILTERS = ["select", "update", "delete"];

export const PostgresNode = defineNode({
  type: "postgresql",
  displayName: "PostgreSQL",
  description: "Query and modify an external PostgreSQL database.",
  icon: "https://static.dypai.es/icons/postgresql.svg",
  logo_url: "https://static.dypai.es/icons/postgresql.svg",
  color: "#336791",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "postgresql", required: true },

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

    // ── Raw SQL ──────────────────────────────────────────
    {
      name: "query",
      displayName: "SQL",
      type: "string",
      required: true,
      // Raw so the engine does not expand ${...}; the SQL layer turns {name}
      // placeholders into real bind params instead of string interpolation.
      renderMode: "raw",
      typeOptions: { widget: "code_editor", language: "sql", rows: 8 },
      description: "Use {variable} for safe bind parameters. Never concatenate values into the string.",
      displayOptions: { show: { operation: ["query", "execute"] } },
    },
    {
      name: "params",
      displayName: "Parameters",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Values for the {variable} placeholders in the SQL.",
      displayOptions: { show: { operation: ["query", "execute"] } },
    },

    // ── Table operations ─────────────────────────────────
    {
      name: "schema_name",
      displayName: "Schema",
      type: "string",
      default: "public",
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
      description: `Conditions as { column, operator, value }. Operators: ${FILTER_OPERATORS.join(", ")}.`,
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
      name: "returning",
      displayName: "Return Modified Rows",
      type: "boolean",
      default: true,
      description: "Adds RETURNING * so the affected rows come back.",
      displayOptions: { show: { operation: ["insert", "update", "delete"] } },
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
      displayOptions: { show: { operation: ["select", "query"] } },
    },
    {
      name: "offset",
      displayName: "Offset",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["select", "query"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};

    if (!creds.host || !creds.database || !creds.username) {
      throw new Error("PostgreSQL credential is incomplete — host, database and user are required.");
    }

    // One short-lived connection per step. The pool is capped at 1 in
    // createExternalPostgresConnection, so it must always be closed.
    const sql = await createExternalPostgresConnection(creds);

    try {
      switch (operation) {
        case "query":
        case "execute": {
          // {variable} → $1,$2… plus the two typing layers, the same pipeline
          // the dypai_database node uses. See sql/placeholders.ts for why.
          const { query, params, skipTypingIndices } = processRuntimePlaceholders(i.query, {
            input: i,
            params: i.params,
            currentUser: ctx.context.currentUser,
            limit: i.limit,
            offset: i.offset,
            resolveContextPath: (path: string) => ctx.context.getRuntimeValue(path),
          });
          const typed = await typeBindValuesAuto(sql, query, params, skipTypingIndices);
          return await sql.unsafe(query, typed as any[]);
        }

        case "select": {
          const table = getTableRef(sql, i.schema_name || "public", i.table_name);
          const where = buildWhereClause(sql, i.filters || []);
          const orderBy = i.sort_by
            ? sql`ORDER BY ${sql(i.sort_by)} ${i.order === "DESC" ? sql`DESC` : sql`ASC`}`
            : sql``;
          return await sql`
            SELECT * FROM ${table}
            ${where}
            ${orderBy}
            LIMIT ${i.limit ?? 100}
            OFFSET ${i.offset ?? 0}
          `;
        }

        case "insert": {
          const table = getTableRef(sql, i.schema_name || "public", i.table_name);
          const data = typeof i.data === "string" ? JSON.parse(i.data) : i.data;
          const rows = Array.isArray(data) ? data : [data];
          if (rows.length === 0 || !rows[0] || typeof rows[0] !== "object") {
            throw new Error("'data' must be an object, or a non-empty array of objects.");
          }
          const columns = Object.keys(rows[0]);
          if (columns.length === 0) throw new Error("'data' has no columns to insert.");

          // postgres.js takes the column list as rest args, not as an array.
          return i.returning === false
            ? await sql`INSERT INTO ${table} ${sql(rows as any, ...columns)}`
            : await sql`INSERT INTO ${table} ${sql(rows as any, ...columns)} RETURNING *`;
        }

        case "update": {
          const table = getTableRef(sql, i.schema_name || "public", i.table_name);
          const data = typeof i.data === "string" ? JSON.parse(i.data) : i.data;
          if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
            throw new Error("'data' must be a non-empty object of column-value pairs.");
          }
          const where = buildWhereClause(sql, i.filters || []);
          const columns = Object.keys(data);

          return i.returning === false
            ? await sql`UPDATE ${table} SET ${sql(data as any, ...columns)} ${where}`
            : await sql`UPDATE ${table} SET ${sql(data as any, ...columns)} ${where} RETURNING *`;
        }

        case "delete": {
          const table = getTableRef(sql, i.schema_name || "public", i.table_name);
          const where = buildWhereClause(sql, i.filters || []);
          return i.returning === false
            ? await sql`DELETE FROM ${table} ${where}`
            : await sql`DELETE FROM ${table} ${where} RETURNING *`;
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

    // An unfiltered UPDATE/DELETE hits every row in the table.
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
      if (first && !["select", "with", "table", "values", "show", "explain"].includes(first)) {
        issues.push({
          error: "invalid_parameter",
          detail: `'query' is for read statements; '${first.toUpperCase()}' should use the Execute operation instead.`,
        });
      }
    }

    if (typeof params.data === "string" && params.data.trim() && ["insert", "update"].includes(params.operation)) {
      try {
        JSON.parse(params.data);
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'data' is not valid JSON." });
      }
    }

    if (Array.isArray(params.filters)) {
      const allowed = new Set<string>(FILTER_OPERATORS as readonly string[]);
      params.filters.forEach((f: any, idx: number) => {
        if (f?.or) return;
        if (!f?.column && !f?.field) {
          issues.push({ error: "invalid_parameter", detail: `Filter at index ${idx} is missing 'column'.` });
          return;
        }
        const op = f.operator || "eq";
        if (!allowed.has(op)) {
          issues.push({
            error: "invalid_parameter",
            detail: `Filter at index ${idx} uses unsupported operator '${op}'. Supported: ${FILTER_OPERATORS.join(", ")}.`,
          });
        }
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("ECONNREFUSED")) return "Cannot reach the PostgreSQL server. Check host, port and firewall rules.";
    if (msg.includes("ETIMEDOUT") || msg.includes("connect_timeout")) return "Connection to PostgreSQL timed out. Check that the host is reachable from DYPAI.";
    if (msg.includes("password authentication failed")) return "PostgreSQL rejected the credentials. Check user and password.";
    if (msg.includes("does not exist") && msg.includes("database")) return "That database does not exist on the server.";
    if (msg.includes("permission denied")) return "The database user lacks permission for this operation.";
    if (msg.includes("relation") && msg.includes("does not exist")) return "Table not found. Check the schema and table name.";
    if (msg.includes("SELF_SIGNED_CERT") || msg.includes("self signed certificate")) {
      return "The server's TLS certificate is self-signed. Set SSL to 'preferred' in the credential if that is expected.";
    }
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    schema: input.schema_name || "public",
    table: input.table_name,
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
