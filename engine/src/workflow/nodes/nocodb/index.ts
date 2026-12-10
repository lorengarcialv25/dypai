import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const NocoDbCredentials = defineCredentials({
  name: "nocodb",
  display_name: "NocoDB",
  description: "Host and API token for a NocoDB instance (cloud or self-hosted).",
  logo_url: "https://static.dypai.es/icons/nocodb.png?v=20260812",
  schema_json: {
    properties: [
      { name: "host", displayName: "Host", type: "string", required: true, description: "Base URL of your NocoDB instance.", placeholder: "https://app.nocodb.com" },
      { name: "apiToken", displayName: "API Token", type: "string", required: true, description: "Create it in NocoDB → Account Settings → Tokens.", placeholder: "xc-token value" },
    ],
  },
});

// ─── Filters → NocoDB `where` ────────────────────────────────────

/**
 * Canonical DYPAI operators mapped onto NocoDB's comparison keywords, so a
 * filter written for dypai_database or supabase also works here.
 */
const OPERATOR_MAP: Record<string, string> = {
  eq: "eq", equal: "eq",
  neq: "neq", not_equal: "neq",
  gt: "gt", gte: "ge", lt: "lt", lte: "le",
  like: "like", ilike: "like",
  in: "in",
  is_null: "isnull", not_null: "isnotnull",
};

export interface NocoFilter {
  column?: string;
  field?: string;
  operator?: string;
  value?: any;
}

/**
 * Builds NocoDB's `where` expression: (col,op,value)~and(col2,op,value2).
 *
 * Values are not escapable in this syntax, so a value containing the delimiters
 * would silently corrupt the expression — those are rejected instead.
 */
export function buildNocoWhere(filters: NocoFilter[] | undefined): string | undefined {
  if (!Array.isArray(filters) || filters.length === 0) return undefined;

  const parts = filters.map((f, index) => {
    const col = f.column || f.field;
    if (!col) {
      throw new Error(
        `Filter at index ${index} is missing 'column'. Expected { column: "name", operator: "eq", value: "..." }.`,
      );
    }
    const op = (f.operator || "eq").toLowerCase();
    const mapped = OPERATOR_MAP[op];
    if (!mapped) {
      throw new Error(
        `Unsupported filter operator '${f.operator}'. Supported: ${Object.keys(OPERATOR_MAP).join(", ")}.`,
      );
    }
    if (mapped === "isnull" || mapped === "isnotnull") return `(${col},${mapped})`;

    const raw = Array.isArray(f.value) ? f.value.join(",") : String(f.value ?? "");
    if (/[(),~]/.test(raw)) {
      throw new Error(
        `Filter value for '${col}' contains a character NocoDB cannot escape in a where expression: ( ) , or ~`,
      );
    }
    return `(${col},${mapped},${raw})`;
  });

  return parts.join("~and");
}

// ─── Helpers ─────────────────────────────────────────────────────

export function normalizeHost(host: string): string {
  if (!host) throw new Error("NocoDB credential is missing the host URL.");
  return String(host).trim().replace(/\/+$/, "");
}

const NOCO_SPEC: ConnectorSpec = {
  name: "NocoDB",
  baseUrl: (creds) => `${normalizeHost(creds.host)}/api/v2`,
  // NocoDB authenticates on a custom header, not Authorization.
  auth: { type: "header", field: "apiToken", name: "xc-token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const b = res.body;
    const detail = b && typeof b === "object" ? (b.msg || b.message || JSON.stringify(b)) : b;
    return `NocoDB API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

function parseJson(value: any, field: string): any {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`'${field}' is not valid JSON.`);
  }
}

// ─── Node Definition ─────────────────────────────────────────────

export const NocoDbNode = defineNode({
  type: "nocodb",
  displayName: "NocoDB",
  description: "Create, read, update and delete records in NocoDB tables.",
  icon: "https://static.dypai.es/icons/nocodb.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/nocodb.png?v=20260812",
  color: "#1E88E5",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "nocodb", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create Record", value: "record_create" },
        { name: "Get Record", value: "record_get" },
        { name: "Get Many Records", value: "record_get_many" },
        { name: "Update Record", value: "record_update" },
        { name: "Delete Record", value: "record_delete" },
        { name: "Count Records", value: "record_count" },
      ],
      default: "record_get_many",
      required: true,
    },
    {
      name: "table_id",
      displayName: "Table ID",
      type: "string",
      required: true,
      description: "NocoDB table ID, visible in the table URL.",
    },
    {
      name: "record_id",
      displayName: "Record ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["record_get", "record_update", "record_delete"] } },
    },
    {
      name: "data",
      displayName: "Data",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Field-value object, or an array of objects for a bulk write.",
      displayOptions: { show: { operation: ["record_create", "record_update"] } },
    },
    {
      name: "filters",
      displayName: "Filters",
      type: "filter_list",
      default: [],
      required: false,
      typeOptions: { widget: "filter_builder" },
      description: "Conditions as { column, operator, value }. Same format as the DYPAI Database node.",
      displayOptions: { show: { operation: ["record_get_many", "record_count"] } },
    },
    {
      name: "fields",
      displayName: "Fields",
      type: "string",
      required: false,
      placeholder: "Id,Title,Status",
      description: "Comma-separated fields to return. Empty returns all.",
      displayOptions: { show: { operation: ["record_get_many", "record_get"] } },
    },
    {
      name: "sort",
      displayName: "Sort",
      type: "string",
      required: false,
      placeholder: "-CreatedAt",
      description: "Field name; prefix with - for descending.",
      displayOptions: { show: { operation: ["record_get_many"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      description: "NocoDB caps a single page at 1000.",
      displayOptions: { show: { operation: ["record_get_many"] } },
    },
    {
      name: "offset",
      displayName: "Offset",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["record_get_many"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(NOCO_SPEC, { method, path, body, query }, creds);

    const table = () => `/tables/${encodeURIComponent(i.table_id)}/records`;

    switch (operation) {
      case "record_create": {
        const data = parseJson(i.data, "data");
        const res = await api("POST", table(), data);
        // A single-object create returns one record; hand it back unwrapped.
        return Array.isArray(data) ? { records: res, total: Array.isArray(res) ? res.length : 0 } : res;
      }

      case "record_get":
        return api("GET", `${table()}/${encodeURIComponent(i.record_id)}`, undefined,
          i.fields ? { fields: i.fields } : undefined);

      case "record_get_many": {
        const query: Record<string, any> = {
          limit: Math.min(Number(i.limit ?? 50) || 50, 1000),
        };
        const where = buildNocoWhere(i.filters);
        if (where) query.where = where;
        if (i.offset) query.offset = i.offset;
        if (i.fields) query.fields = i.fields;
        if (i.sort) query.sort = i.sort;

        const res = await api("GET", table(), undefined, query);
        const list = Array.isArray(res.list) ? res.list : [];
        return { records: list, total: list.length, page_info: res.pageInfo };
      }

      case "record_update": {
        const data = parseJson(i.data, "data");
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new Error("'data' must be an object of field-value pairs.");
        }
        // v2 takes the primary key inside the body, not in the path.
        return api("PATCH", table(), { Id: i.record_id, ...data });
      }

      case "record_delete":
        await api("DELETE", table(), { Id: i.record_id });
        return { ok: true, id: i.record_id };

      case "record_count": {
        const where = buildNocoWhere(i.filters);
        const res = await api("GET", `/tables/${encodeURIComponent(i.table_id)}/records/count`,
          undefined, where ? { where } : undefined);
        return { count: Number(res.count ?? 0) };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (typeof params.data === "string" && params.data.trim()
      && ["record_create", "record_update"].includes(params.operation)) {
      try {
        JSON.parse(params.data);
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'data' is not valid JSON." });
      }
    }

    if (Array.isArray(params.filters)) {
      params.filters.forEach((f: NocoFilter, idx: number) => {
        if (!f?.column && !f?.field) {
          issues.push({ error: "invalid_parameter", detail: `Filter at index ${idx} is missing 'column'.` });
          return;
        }
        const op = (f.operator || "eq").toLowerCase();
        if (!OPERATOR_MAP[op]) {
          issues.push({
            error: "invalid_parameter",
            detail: `Filter at index ${idx} uses unsupported operator '${f.operator}'. Supported: ${Object.keys(OPERATOR_MAP).join(", ")}.`,
          });
        }
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401") || msg.includes("403")) return "NocoDB rejected the API token. Check the token and the host URL.";
    if (msg.includes("404")) return "Table or record not found. Check the table ID.";
    if (msg.includes("Invalid where")) return "The filter expression was rejected. Check the field names.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    table_id: input.table_id,
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
