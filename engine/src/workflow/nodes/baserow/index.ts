import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const BaserowCredentials = defineCredentials({
  name: "baserow",
  display_name: "Baserow",
  description: "Host and database token for a Baserow instance (cloud or self-hosted).",
  logo_url: "https://static.dypai.es/icons/baserow.png?v=20260812",
  schema_json: {
    properties: [
      { name: "host", displayName: "Host", type: "string", required: true, description: "Base URL of your Baserow instance.", placeholder: "https://api.baserow.io" },
      { name: "token", displayName: "Database Token", type: "string", required: true, description: "Create it in Baserow → Settings → Database tokens.", placeholder: "abc123..." },
    ],
  },
});

// ─── Filters → Baserow query params ──────────────────────────────

/**
 * Canonical DYPAI operators mapped onto Baserow's view filter types. Baserow
 * expresses filters as repeated `filter__<field>__<type>=<value>` params.
 */
const OPERATOR_MAP: Record<string, string> = {
  eq: "equal", equal: "equal",
  neq: "not_equal", not_equal: "not_equal",
  gt: "higher_than", gte: "higher_than_or_equal",
  lt: "lower_than", lte: "lower_than_or_equal",
  like: "contains", ilike: "contains",
  in: "single_select_is_any_of",
  is_null: "empty", not_null: "not_empty",
};

export interface BaserowFilter {
  column?: string;
  field?: string;
  operator?: string;
  value?: any;
}

/**
 * Baserow uses one query key per filter. Two conditions on the same field with
 * the same operator would collide in a plain object, so each key is made unique
 * by its operator; a genuine duplicate is reported instead of silently dropped.
 */
export function buildBaserowFilters(
  filters: BaserowFilter[] | undefined,
  matchAny = false,
): Record<string, string> {
  const query: Record<string, string> = {};
  if (!Array.isArray(filters) || filters.length === 0) return query;

  filters.forEach((f, index) => {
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
    const key = `filter__${col}__${mapped}`;
    if (key in query) {
      throw new Error(
        `Two filters use the same field and operator (${col} ${op}). Baserow cannot express that in one request.`,
      );
    }
    const value = mapped === "empty" || mapped === "not_empty"
      ? ""
      : Array.isArray(f.value) ? f.value.join(",") : String(f.value ?? "");
    query[key] = value;
  });

  if (matchAny) query.filter_type = "OR";
  return query;
}

// ─── Helpers ─────────────────────────────────────────────────────

export function normalizeHost(host: string): string {
  if (!host) throw new Error("Baserow credential is missing the host URL.");
  return String(host).trim().replace(/\/+$/, "");
}

const BASEROW_SPEC: ConnectorSpec = {
  name: "Baserow",
  baseUrl: (creds) => `${normalizeHost(creds.host)}/api`,
  // Baserow database tokens use the "Token" scheme, not "Bearer".
  auth: { type: "header", field: "token", name: "Authorization", prefix: "Token " },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const b = res.body;
    const detail = b && typeof b === "object"
      ? (b.detail || b.error || JSON.stringify(b))
      : b;
    return `Baserow API error (${res.status}): ${detail}`;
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

export const BaserowNode = defineNode({
  type: "baserow",
  displayName: "Baserow",
  description: "Create, read, update and delete rows in Baserow tables.",
  icon: "https://static.dypai.es/icons/baserow.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/baserow.png?v=20260812",
  color: "#5190EF",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "baserow", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create Row", value: "row_create" },
        { name: "Get Row", value: "row_get" },
        { name: "Get Many Rows", value: "row_get_many" },
        { name: "Update Row", value: "row_update" },
        { name: "Delete Row", value: "row_delete" },
        { name: "Get Fields", value: "field_get_many" },
      ],
      default: "row_get_many",
      required: true,
    },
    {
      name: "table_id",
      displayName: "Table ID",
      type: "string",
      required: true,
      description: "Numeric table ID, visible in the Baserow URL.",
    },
    {
      name: "row_id",
      displayName: "Row ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["row_get", "row_update", "row_delete"] } },
    },
    {
      name: "data",
      displayName: "Data",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Field-value object keyed by the visible field names.",
      displayOptions: { show: { operation: ["row_create", "row_update"] } },
    },
    {
      name: "filters",
      displayName: "Filters",
      type: "filter_list",
      default: [],
      required: false,
      typeOptions: { widget: "filter_builder" },
      description: "Conditions as { column, operator, value }. Same format as the DYPAI Database node.",
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "match_any",
      displayName: "Match Any Filter",
      type: "boolean",
      default: false,
      description: "Off means every filter must match (AND); on means any of them (OR).",
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "search",
      displayName: "Search",
      type: "string",
      required: false,
      description: "Free-text search across all fields.",
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "order_by",
      displayName: "Order By",
      type: "string",
      required: false,
      placeholder: "-Created",
      description: "Field name; prefix with - for descending.",
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      description: "Baserow caps a single page at 200.",
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "page",
      displayName: "Page",
      type: "number",
      default: 1,
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(BASEROW_SPEC, { method, path, body, query }, creds);

    const rows = () => `/database/rows/table/${encodeURIComponent(i.table_id)}/`;
    // Without this every field comes back as "field_1234" instead of its name.
    const NAMES = { user_field_names: "true" };

    switch (operation) {
      case "row_create":
        return api("POST", rows(), parseJson(i.data, "data"), NAMES);

      case "row_get":
        return api("GET", `${rows()}${encodeURIComponent(i.row_id)}/`, undefined, NAMES);

      case "row_get_many": {
        const query: Record<string, any> = {
          ...NAMES,
          ...buildBaserowFilters(i.filters, i.match_any === true),
          size: Math.min(Number(i.limit ?? 50) || 50, 200),
          page: Number(i.page ?? 1) || 1,
        };
        if (i.search) query.search = i.search;
        if (i.order_by) query.order_by = i.order_by;

        const res = await api("GET", rows(), undefined, query);
        const list = Array.isArray(res.results) ? res.results : [];
        return { rows: list, total: list.length, count: Number(res.count ?? list.length) };
      }

      case "row_update":
        return api("PATCH", `${rows()}${encodeURIComponent(i.row_id)}/`,
          parseJson(i.data, "data"), NAMES);

      case "row_delete":
        await api("DELETE", `${rows()}${encodeURIComponent(i.row_id)}/`);
        return { ok: true, id: i.row_id };

      case "field_get_many": {
        const res = await api("GET", `/database/fields/table/${encodeURIComponent(i.table_id)}/`);
        const list = Array.isArray(res) ? res : [];
        return { fields: list, total: list.length };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (typeof params.data === "string" && params.data.trim()
      && ["row_create", "row_update"].includes(params.operation)) {
      try {
        JSON.parse(params.data);
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'data' is not valid JSON." });
      }
    }

    if (Array.isArray(params.filters)) {
      const seen = new Set<string>();
      params.filters.forEach((f: BaserowFilter, idx: number) => {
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
          return;
        }
        const key = `${f.column || f.field}__${OPERATOR_MAP[op]}`;
        if (seen.has(key)) {
          issues.push({
            error: "invalid_parameter",
            detail: `Filters ${idx} repeats the same field and operator. Baserow cannot express that in one request.`,
          });
        }
        seen.add(key);
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401") || msg.includes("403")) {
      return "Baserow rejected the token. Check the database token and that it grants access to this table.";
    }
    if (msg.includes("404") || msg.includes("ERROR_TABLE_DOES_NOT_EXIST")) return "Table or row not found. Check the table ID.";
    if (msg.includes("ERROR_FILTER_FIELD_NOT_FOUND")) return "A filter references a field that does not exist in the table.";
    if (msg.includes("ERROR_REQUEST_BODY_VALIDATION")) return "Baserow rejected the payload — check the field names and value types.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    table_id: input.table_id,
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
