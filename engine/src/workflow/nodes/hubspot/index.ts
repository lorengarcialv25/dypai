import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// The connector runtime handles transport (auth, retry, timeout, SSRF host
// guard). Content-Type is kept in defaultHeaders so it's sent on every request
// (incl. bodyless GETs), exactly like the original helper. isError reproduces
// HubSpot's `message`-or-raw-text error format; mapResponse keeps 204 -> { ok }.
const HUBSPOT_SPEC: ConnectorSpec = {
  name: "HubSpot",
  baseUrl: "https://api.hubapi.com",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const detail = res.body && typeof res.body === "object"
      ? (res.body.message || JSON.stringify(res.body))
      : res.body;
    return `HubSpot API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 ? { ok: true } : body),
};

async function hubspotApi(token: string, method: string, path: string, body?: any, params?: Record<string, string>): Promise<any> {
  return callConnector(HUBSPOT_SPEC, { method, path, body, query: params }, { token });
}

// ─── CRM object helper ──────────────────────────────────────────

async function crmOperation(token: string, objectType: string, operation: string, ctx: NodeExecutionContext): Promise<any> {
  const { object_id, properties, limit, query } = ctx.input;

  switch (operation) {
    case "create":
      return hubspotApi(token, "POST", `/crm/v3/objects/${objectType}`, { properties });
    case "get":
      return hubspotApi(token, "GET", `/crm/v3/objects/${objectType}/${object_id}`);
    case "get_many":
      return hubspotApi(token, "GET", `/crm/v3/objects/${objectType}`, undefined, { limit: String(limit || 20) });
    case "update":
      return hubspotApi(token, "PATCH", `/crm/v3/objects/${objectType}/${object_id}`, { properties });
    case "delete":
      return hubspotApi(token, "DELETE", `/crm/v3/objects/${objectType}/${object_id}`);
    case "search":
      return hubspotApi(token, "POST", `/crm/v3/objects/${objectType}/search`, {
        filterGroups: query ? [{ filters: [{ propertyName: "email", operator: "CONTAINS_TOKEN", value: `*${query}*` }] }] : [],
        limit: limit || 20,
      });
    default:
      throw new Error(`Unknown CRM operation: ${operation}`);
  }
}

// ─── Node Definition ─────────────────────────────────────────────

export const HubSpotNode = defineNode({
  type: "hubspot",
  displayName: "HubSpot",
  description: "Manage contacts, companies, deals, and tickets in HubSpot CRM.",
  icon: "https://static.dypai.es/icons/HubSpot.jpg",
  logo_url: "https://static.dypai.es/icons/HubSpot.jpg",
  color: "#FF7A59",
  version: "1.0.0",
  category: "CRM",
  callableByAgent: true,

  credentials: { type: "hubspot", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Contact", value: "contacts" },
        { name: "Company", value: "companies" },
        { name: "Deal", value: "deals" },
        { name: "Ticket", value: "tickets" },
      ],
      default: "contacts",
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
        { name: "Delete", value: "delete" },
        { name: "Search", value: "search" },
      ],
      default: "get_many",
      required: true,
    },
    {
      name: "object_id",
      displayName: "Object ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get", "update", "delete"] } },
    },
    {
      name: "properties",
      displayName: "Properties",
      type: "json",
      required: true,
      description: 'JSON object of properties. Contacts: {"email":"...","firstname":"...","lastname":"..."}. Deals: {"dealname":"...","amount":"...","dealstage":"..."}.',
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "query",
      displayName: "Search Query",
      type: "string",
      required: false,
      description: "Search term (searches by email for contacts, name for companies).",
      displayOptions: { show: { operation: ["search"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 20,
      displayOptions: { show: { operation: ["get_many", "search"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { resource, operation } = ctx.input;
    const token = ctx.credentials.token || ctx.credentials.apiKey || ctx.credentials.accessToken || "";
    const props = ctx.input.properties ? (typeof ctx.input.properties === "string" ? JSON.parse(ctx.input.properties) : ctx.input.properties) : undefined;
    ctx.input.properties = props;
    return crmOperation(token, resource, operation, ctx);
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Invalid HubSpot token. Check your credentials.";
    if (msg.includes("403")) return "HubSpot token lacks permissions for this operation.";
    return msg;
  },
});
