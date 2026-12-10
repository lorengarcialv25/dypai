import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const OdooCredentials = defineCredentials({
  name: "odoo",
  display_name: "Odoo",
  description: "URL, database and login for an Odoo instance.",
  logo_url: "https://static.dypai.es/icons/odoo.png?v=20260812",
  schema_json: {
    properties: [
      { name: "url", displayName: "URL", type: "string", required: true, placeholder: "https://miempresa.odoo.com" },
      { name: "db", displayName: "Database", type: "string", required: true, placeholder: "miempresa" },
      { name: "username", displayName: "User", type: "string", required: true, placeholder: "admin@empresa.com" },
      { name: "password", displayName: "Password or API Key", type: "string", required: true, description: "An API key is recommended over the account password." },
    ],
  },
});

// ─── JSON-RPC transport ──────────────────────────────────────────

export function normalizeUrl(url: string): string {
  if (!url) throw new Error("Odoo credential is missing the URL.");
  return String(url).trim().replace(/\/+$/, "").replace(/\/jsonrpc$/, "");
}

const ODOO_SPEC: ConnectorSpec = {
  name: "Odoo",
  baseUrl: (creds) => normalizeUrl(creds.url),
  auth: { type: "none" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (!res.ok) return `Odoo API error (HTTP ${res.status})`;
    // JSON-RPC always answers 200; failures live in the `error` member.
    const err = res.body?.error;
    if (err) {
      const data = err.data ?? {};
      const detail = data.message || err.message || JSON.stringify(err);
      return `Odoo error${data.name ? ` [${data.name}]` : ""}: ${detail}`;
    }
    return null;
  },
  mapResponse: (body) => body?.result,
};

/** One JSON-RPC envelope. `id` is fixed: Odoo does not correlate on it here. */
function rpc(service: string, method: string, args: any[]) {
  return { jsonrpc: "2.0", method: "call", id: 1, params: { service, method, args } };
}

function parseJson(value: any, field: string): any {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`'${field}' is not valid JSON.`);
  }
}

/**
 * Canonical DYPAI operators mapped onto Odoo domain operators. Odoo domains are
 * arrays of [field, operator, value] triples, ANDed by default.
 */
const OPERATOR_MAP: Record<string, string> = {
  eq: "=", equal: "=",
  neq: "!=", not_equal: "!=",
  gt: ">", gte: ">=", lt: "<", lte: "<=",
  like: "ilike", ilike: "ilike",
  in: "in",
  is_null: "=", not_null: "!=",
};

export interface OdooFilter {
  column?: string;
  field?: string;
  operator?: string;
  value?: any;
}

export function buildOdooDomain(filters: OdooFilter[] | undefined): any[] {
  if (!Array.isArray(filters) || filters.length === 0) return [];
  return filters.map((f, index) => {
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
    // Odoo represents "no value" as boolean false, not null.
    if (op === "is_null") return [col, "=", false];
    if (op === "not_null") return [col, "!=", false];
    if (op === "in") return [col, "in", Array.isArray(f.value) ? f.value : String(f.value ?? "").split(",")];
    return [col, mapped, f.value];
  });
}

// ─── Node Definition ─────────────────────────────────────────────

export const OdooNode = defineNode({
  type: "odoo",
  displayName: "Odoo",
  description: "Read and write Odoo records through the external JSON-RPC API.",
  icon: "https://static.dypai.es/icons/odoo.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/odoo.png?v=20260812",
  color: "#714B67",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "odoo", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Search Records", value: "search_read" },
        { name: "Get Record", value: "read" },
        { name: "Create Record", value: "create" },
        { name: "Update Record", value: "write" },
        { name: "Delete Record", value: "unlink" },
        { name: "Count Records", value: "search_count" },
        { name: "Get Fields", value: "fields_get" },
      ],
      default: "search_read",
      required: true,
    },
    {
      name: "model",
      displayName: "Model",
      type: "string",
      required: true,
      placeholder: "res.partner",
      description: "Odoo model name, e.g. res.partner, sale.order, product.template.",
    },
    {
      name: "record_id",
      displayName: "Record ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["read", "write", "unlink"] } },
    },
    {
      name: "data",
      displayName: "Fields",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Field-value object, e.g. {"name":"Acme","email":"a@b.com"}.',
      displayOptions: { show: { operation: ["create", "write"] } },
    },
    {
      name: "filters",
      displayName: "Filters",
      type: "filter_list",
      default: [],
      required: false,
      typeOptions: { widget: "filter_builder" },
      description: "Conditions as { column, operator, value }. Same format as the DYPAI Database node.",
      displayOptions: { show: { operation: ["search_read", "search_count"] } },
    },
    {
      name: "fields",
      displayName: "Fields to Return",
      type: "string",
      required: false,
      placeholder: "id,name,email",
      description: "Comma-separated. Empty returns every field, which is slow on large models.",
      displayOptions: { show: { operation: ["search_read", "read"] } },
    },
    {
      name: "order",
      displayName: "Order",
      type: "string",
      required: false,
      placeholder: "create_date desc",
      displayOptions: { show: { operation: ["search_read"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["search_read"] } },
    },
    {
      name: "offset",
      displayName: "Offset",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["search_read"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};
    if (!creds.url || !creds.db || !creds.username || !creds.password) {
      throw new Error("Odoo credential is incomplete — URL, database, user and password are required.");
    }

    const call = (body: any) =>
      callConnector(ODOO_SPEC, { method: "POST", path: "/jsonrpc", body }, creds);

    // Odoo's external API takes a numeric uid, not the login, so every run
    // authenticates first. There is no session to reuse across steps.
    const uid = await call(rpc("common", "login", [creds.db, creds.username, creds.password]));
    if (!uid || uid === false) {
      throw new Error("Odoo rejected the login. Check the database name, user and password/API key.");
    }

    const execute = (method: string, args: any[], kwargs: Record<string, any> = {}) =>
      call(rpc("object", "execute_kw", [creds.db, uid, creds.password, i.model, method, args, kwargs]));

    const fieldList = () =>
      i.fields ? String(i.fields).split(",").map((f) => f.trim()).filter(Boolean) : undefined;

    switch (operation) {
      case "search_read": {
        const kwargs: Record<string, any> = { limit: Number(i.limit ?? 50) || 50 };
        const fields = fieldList();
        if (fields) kwargs.fields = fields;
        if (i.offset) kwargs.offset = Number(i.offset);
        if (i.order) kwargs.order = i.order;

        const records = await execute("search_read", [buildOdooDomain(i.filters)], kwargs);
        const list = Array.isArray(records) ? records : [];
        return { records: list, total: list.length };
      }

      case "read": {
        const kwargs: Record<string, any> = {};
        const fields = fieldList();
        if (fields) kwargs.fields = fields;
        const records = await execute("read", [[Number(i.record_id)]], kwargs);
        const record = Array.isArray(records) ? records[0] : records;
        if (!record) throw new Error(`No ${i.model} record with ID ${i.record_id}.`);
        return record;
      }

      case "create": {
        const data = parseJson(i.data, "data");
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new Error("'data' must be an object of field-value pairs.");
        }
        const id = await execute("create", [data]);
        return { id, model: i.model };
      }

      case "write": {
        const data = parseJson(i.data, "data");
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new Error("'data' must be an object of field-value pairs.");
        }
        const ok = await execute("write", [[Number(i.record_id)], data]);
        return { ok: ok === true, id: Number(i.record_id), model: i.model };
      }

      case "unlink": {
        const ok = await execute("unlink", [[Number(i.record_id)]]);
        return { ok: ok === true, id: Number(i.record_id), model: i.model };
      }

      case "search_count": {
        const count = await execute("search_count", [buildOdooDomain(i.filters)]);
        return { count: Number(count ?? 0) };
      }

      case "fields_get": {
        const fields = await execute("fields_get", [], {
          attributes: ["string", "type", "required", "readonly", "relation"],
        });
        return { fields: fields ?? {}, total: Object.keys(fields ?? {}).length };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (typeof params.data === "string" && params.data.trim() && ["create", "write"].includes(params.operation)) {
      try {
        const parsed = JSON.parse(params.data);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          issues.push({ error: "invalid_parameter", detail: "'data' must be a JSON object of field-value pairs." });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'data' is not valid JSON." });
      }
    }

    if (typeof params.model === "string" && params.model.trim() && !params.model.includes(".")) {
      issues.push({
        error: "invalid_parameter",
        detail: `'${params.model}' does not look like an Odoo model name — they are dotted, e.g. res.partner.`,
      });
    }

    if (Array.isArray(params.filters)) {
      params.filters.forEach((f: OdooFilter, idx: number) => {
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
    if (msg.includes("rejected the login")) return msg;
    if (msg.includes("AccessDenied") || msg.includes("Access Denied")) return "Odoo denied access. Check the user's permissions on that model.";
    if (msg.includes("AccessError")) return "The user lacks read or write rights on this model or record.";
    if (msg.includes("Object ") && msg.includes("doesn't exist")) return "That Odoo model does not exist. Check the name (e.g. res.partner).";
    if (msg.includes("Invalid field")) return "A field name does not exist on this model. Use Get Fields to list valid ones.";
    if (msg.includes("ECONNREFUSED")) return "Cannot reach the Odoo server. Check the URL and firewall rules.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    model: input.model,
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
