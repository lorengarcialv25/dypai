import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// The connector runtime handles transport (auth, retry, timeout, SSRF host
// guard). Content-Type is kept in defaultHeaders so it's sent on every request
// (incl. bodyless GETs), exactly like the original helper. isError reproduces
// Airtable's nested `error.message`-or-raw-text format. No 204 mapping: the
// original always parsed the JSON body, which the runtime returns by default.
const AIRTABLE_SPEC: ConnectorSpec = {
  name: "Airtable",
  baseUrl: "https://api.airtable.com/v0",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const detail = res.body && typeof res.body === "object"
      ? (res.body.error?.message || JSON.stringify(res.body))
      : res.body;
    return `Airtable API error (${res.status}): ${detail}`;
  },
};

async function airtableApi(token: string, method: string, path: string, body?: any, params?: Record<string, string>): Promise<any> {
  return callConnector(AIRTABLE_SPEC, { method, path, body, query: params }, { token });
}

// ─── Node Definition ─────────────────────────────────────────────

export const AirtableNode = defineNode({
  type: "airtable",
  displayName: "Airtable",
  description: "Create, read, update, and delete records in Airtable bases.",
  icon: "https://static.dypai.es/icons/Airtable.png",
  logo_url: "https://static.dypai.es/icons/Airtable.png",
  color: "#18BFFF",
  version: "1.0.0",
  category: "Productivity",
  callableByAgent: true,

  credentials: { type: "airtable", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create Record", value: "create" },
        { name: "Get Record", value: "get" },
        { name: "List Records", value: "list" },
        { name: "Update Record", value: "update" },
        { name: "Delete Record", value: "delete" },
        { name: "Search Records", value: "search" },
        { name: "List Bases", value: "list_bases" },
        { name: "Get Base Schema", value: "get_schema" },
      ],
      default: "list",
      required: true,
    },
    {
      name: "base_id",
      displayName: "Base ID",
      type: "string",
      required: true,
      description: "Airtable base ID (starts with 'app').",
      displayOptions: { show: { operation: ["create", "get", "list", "update", "delete", "search", "get_schema"] } },
    },
    {
      name: "table_name",
      displayName: "Table Name",
      type: "string",
      required: true,
      description: "Table name or ID.",
      displayOptions: { show: { operation: ["create", "get", "list", "update", "delete", "search"] } },
    },
    {
      name: "record_id",
      displayName: "Record ID",
      type: "string",
      required: true,
      description: "Record ID (starts with 'rec').",
      displayOptions: { show: { operation: ["get", "update", "delete"] } },
    },
    {
      name: "fields",
      displayName: "Fields",
      type: "json",
      required: true,
      description: 'Record fields as JSON: {"Name": "John", "Email": "john@test.com", "Status": "Active"}',
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "formula",
      displayName: "Filter Formula",
      type: "string",
      required: false,
      description: "Airtable formula to filter records. E.g: {Status} = 'Active'",
      displayOptions: { show: { operation: ["list", "search"] } },
    },
    {
      name: "sort_field",
      displayName: "Sort Field",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["list", "search"] } },
    },
    {
      name: "sort_direction",
      displayName: "Sort Direction",
      type: "options",
      options: [
        { name: "Ascending", value: "asc" },
        { name: "Descending", value: "desc" },
      ],
      default: "asc",
      displayOptions: { show: { operation: ["list", "search"] } },
    },
    {
      name: "view",
      displayName: "View",
      type: "string",
      required: false,
      description: "Name of the view to use.",
      displayOptions: { show: { operation: ["list", "search"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 100,
      description: "Max records (Airtable max per request: 100).",
      displayOptions: { show: { operation: ["list", "search"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, base_id, table_name, record_id } = ctx.input;
    const token = ctx.credentials.token || ctx.credentials.apiKey || ctx.credentials.accessToken || "";
    const tablePath = `/${base_id}/${encodeURIComponent(table_name || "")}`;

    switch (operation) {
      case "create": {
        const fields = typeof ctx.input.fields === "string" ? JSON.parse(ctx.input.fields) : ctx.input.fields;
        const result = await airtableApi(token, "POST", tablePath, { fields });
        return result;
      }

      case "get":
        return airtableApi(token, "GET", `${tablePath}/${record_id}`);

      case "list":
      case "search": {
        const params: Record<string, string> = {};
        if (ctx.input.formula) params.filterByFormula = ctx.input.formula;
        if (ctx.input.view) params.view = ctx.input.view;
        if (ctx.input.limit) params.maxRecords = String(ctx.input.limit);
        if (ctx.input.sort_field) {
          params["sort[0][field]"] = ctx.input.sort_field;
          params["sort[0][direction]"] = ctx.input.sort_direction || "asc";
        }
        const result = await airtableApi(token, "GET", tablePath, undefined, params);
        return result.records || result;
      }

      case "update": {
        const fields = typeof ctx.input.fields === "string" ? JSON.parse(ctx.input.fields) : ctx.input.fields;
        return airtableApi(token, "PATCH", `${tablePath}/${record_id}`, { fields });
      }

      case "delete": {
        const result = await airtableApi(token, "DELETE", `${tablePath}/${record_id}`);
        return { deleted: true, id: result.id };
      }

      case "list_bases":
        return airtableApi(token, "GET", "/meta/bases");

      case "get_schema":
        return airtableApi(token, "GET", `/meta/bases/${base_id}/tables`);

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401") || msg.includes("AUTHENTICATION_REQUIRED")) return "Invalid Airtable token. Check your credentials.";
    if (msg.includes("404") || msg.includes("NOT_FOUND")) return "Base, table, or record not found. Check the IDs.";
    if (msg.includes("422")) return `Airtable validation error: ${msg}`;
    return msg;
  },
});
