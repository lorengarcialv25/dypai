import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const PipedriveCredentials = defineCredentials({
  name: "pipedrive",
  display_name: "Pipedrive API Token",
  description: "API token for the Pipedrive CRM.",
  logo_url: "https://static.dypai.es/icons/pipedrive.png?v=20260812",
  schema_json: {
    properties: [
      { name: "apiToken", displayName: "API Token", type: "string", required: true, description: "Find it in Pipedrive → Personal preferences → API.", placeholder: "abc123..." },
      { name: "companyDomain", displayName: "Company Domain", type: "string", required: false, description: "Optional. Uses your company subdomain instead of the shared host.", placeholder: "miempresa" },
    ],
  },
});

const PIPEDRIVE_SPEC: ConnectorSpec = {
  name: "Pipedrive",
  baseUrl: (creds) =>
    creds.companyDomain
      ? `https://${String(creds.companyDomain).trim()}.pipedrive.com/api/v1`
      : "https://api.pipedrive.com/v1",
  // Pipedrive v1 authenticates with a query parameter, not a header.
  auth: { type: "query", field: "apiToken", name: "api_token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok && res.body?.success !== false) return null;
    const b = res.body;
    const detail = b && typeof b === "object"
      ? (b.error_info ? `${b.error} (${b.error_info})` : b.error || JSON.stringify(b))
      : b;
    return `Pipedrive API error (${res.status}): ${detail}`;
  },
  // Every Pipedrive response is wrapped in { success, data, additional_data }.
  mapResponse: (body, res) => {
    if (res.status === 204 || body === null) return { ok: true };
    return body && typeof body === "object" && "data" in body ? body : { data: body };
  },
};

const RESOURCE_PATHS: Record<string, string> = {
  deal: "deals",
  person: "persons",
  organization: "organizations",
  activity: "activities",
  lead: "leads",
  note: "notes",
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

export const PipedriveNode = defineNode({
  type: "pipedrive",
  displayName: "Pipedrive",
  description: "Manage deals, persons, organizations, activities and leads in Pipedrive.",
  icon: "https://static.dypai.es/icons/pipedrive.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/pipedrive.png?v=20260812",
  color: "#017737",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "pipedrive", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Deal", value: "deal" },
        { name: "Person", value: "person" },
        { name: "Organization", value: "organization" },
        { name: "Activity", value: "activity" },
        { name: "Lead", value: "lead" },
        { name: "Note", value: "note" },
      ],
      default: "deal",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create" },
        { name: "Get", value: "get" },
        { name: "Get Many", value: "get_many" },
        { name: "Update", value: "update" },
        { name: "Search", value: "search" },
        { name: "Delete", value: "delete" },
      ],
      default: "get_many",
      required: true,
    },
    {
      name: "record_id",
      displayName: "ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get", "update", "delete"] } },
    },
    {
      name: "title",
      displayName: "Title / Name",
      type: "string",
      required: true,
      description: "Deal or lead title, or person/organization name.",
      displayOptions: { show: { operation: ["create"] } },
    },
    {
      name: "data",
      displayName: "Fields",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Extra Pipedrive fields, e.g. {"value":1000,"currency":"EUR","org_id":5}.',
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "query",
      displayName: "Search",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["search"] } },
    },
    {
      name: "filter_id",
      displayName: "Filter ID",
      type: "string",
      required: false,
      description: "Apply a saved Pipedrive filter.",
      displayOptions: { show: { operation: ["get_many"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["get_many", "search"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, resource, limit } = i;
    const creds = ctx.credentials || {};

    const path = RESOURCE_PATHS[resource];
    if (!path) throw new Error(`Unknown resource: ${resource}`);

    const api = (method: string, p: string, body?: any, query?: Record<string, any>) =>
      callConnector(PIPEDRIVE_SPEC, { method, path: p, body, query }, creds);

    const payload = () => {
      const extra = parseJson(i.data, "data") ?? {};
      if (typeof extra !== "object" || Array.isArray(extra)) {
        throw new Error("'data' must be an object of Pipedrive fields.");
      }
      // Pipedrive names the main field differently per resource.
      const titleKey = ["person", "organization"].includes(resource) ? "name" : "title";
      return i.title ? { [titleKey]: i.title, ...extra } : extra;
    };

    switch (operation) {
      case "create": {
        const res = await api("POST", `/${path}`, payload());
        return res.data ?? res;
      }

      case "get": {
        const res = await api("GET", `/${path}/${encodeURIComponent(i.record_id)}`);
        return res.data ?? res;
      }

      case "get_many": {
        const query: Record<string, any> = { limit: limit ?? 50 };
        if (i.filter_id) query.filter_id = i.filter_id;
        const res = await api("GET", `/${path}`, undefined, query);
        const items = Array.isArray(res.data) ? res.data : [];
        return { items, total: items.length, more_items: res.additional_data?.pagination?.more_items_in_collection === true };
      }

      case "update": {
        const body = payload();
        if (Object.keys(body).length === 0) {
          throw new Error("update needs at least one field to change — set 'title' or 'data'.");
        }
        const res = await api("PATCH", `/${path}/${encodeURIComponent(i.record_id)}`, body);
        return res.data ?? res;
      }

      case "search": {
        const res = await api("GET", `/${path}/search`, undefined, { term: i.query, limit: limit ?? 50 });
        // Search nests results one level deeper than the list endpoints.
        const items = res.data?.items?.map((entry: any) => entry.item ?? entry) ?? [];
        return { items, total: items.length };
      }

      case "delete":
        await api("DELETE", `/${path}/${encodeURIComponent(i.record_id)}`);
        return { ok: true, id: i.record_id };

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "update" && !params.title && !params.data) {
      issues.push({
        error: "parameter_missing",
        detail: "update needs at least one field to change — set 'title' or 'data'.",
      });
    }

    if (typeof params.data === "string" && params.data.trim()) {
      try {
        const parsed = JSON.parse(params.data);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          issues.push({ error: "invalid_parameter", detail: "'data' must be a JSON object." });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'data' is not valid JSON." });
      }
    }

    if (params.operation === "search" && params.resource === "note") {
      issues.push({
        error: "invalid_operation",
        detail: "Pipedrive has no search endpoint for notes. Use Get Many instead.",
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Pipedrive rejected the API token.";
    if (msg.includes("403")) return "The token lacks permission for this resource.";
    if (msg.includes("404")) return "Record not found. Check the ID and the resource type.";
    if (msg.includes("429")) return "Pipedrive rate limit reached. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({ resource: input.resource, operation: input.operation }),
});
