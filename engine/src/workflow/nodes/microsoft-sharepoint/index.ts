import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import {
  buildGraphSpec, getGraphAccessToken, graphApi,
  GRAPH_AUTH_URL, GRAPH_TOKEN_URL, GRAPH_BASE_SCOPES,
} from "../_shared/microsoft-graph";

const SCOPES = [...GRAPH_BASE_SCOPES, "Sites.ReadWrite.All"];

export const MicrosoftSharePointCredentials = defineCredentials({
  name: "microsoft_sharepoint",
  display_name: "Microsoft SharePoint",
  description: "Connect a Microsoft 365 account to read and write SharePoint lists and files.",
  icon: "lucide:folder-tree",
  logo_url: "https://static.dypai.es/icons/microsoft-sharepoint.png?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    client_mode: "platform",
    auth_url: GRAPH_AUTH_URL,
    token_url: GRAPH_TOKEN_URL,
    scopes: SCOPES,
    auth_query_params: { response_mode: "query", prompt: "consent" },
  },
  schema_json: { properties: [] },
});

const SHAREPOINT_SPEC = buildGraphSpec("Microsoft SharePoint");

function parseJson(value: any, field: string): any {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`'${field}' is not valid JSON.`);
  }
}

export const MicrosoftSharePointNode = defineNode({
  type: "microsoft_sharepoint",
  displayName: "Microsoft SharePoint",
  description: "Work with SharePoint sites, lists and list items through Microsoft Graph.",
  icon: "https://static.dypai.es/icons/microsoft-sharepoint.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/microsoft-sharepoint.png?v=20260812",
  color: "#038387",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "microsoft_sharepoint", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "List Item", value: "item" },
        { name: "List", value: "list" },
        { name: "Site", value: "site" },
        { name: "File", value: "file" },
      ],
      default: "item",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "item_create" },
        { name: "Get", value: "item_get" },
        { name: "Get Many", value: "item_get_many" },
        { name: "Update", value: "item_update" },
        { name: "Delete", value: "item_delete" },
      ],
      default: "item_get_many",
      required: true,
      displayOptions: { show: { resource: ["item"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Many", value: "list_get_many" },
        { name: "Get", value: "list_get" },
        { name: "Get Columns", value: "list_get_columns" },
      ],
      default: "list_get_many",
      required: true,
      displayOptions: { show: { resource: ["list"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Search", value: "site_search" },
        { name: "Get Root", value: "site_get_root" },
        { name: "Get", value: "site_get" },
      ],
      default: "site_search",
      required: true,
      displayOptions: { show: { resource: ["site"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "List Documents", value: "file_get_many" },
        { name: "Upload", value: "file_upload" },
      ],
      default: "file_get_many",
      required: true,
      displayOptions: { show: { resource: ["file"] } },
    },

    {
      name: "site_id",
      displayName: "Site ID",
      type: "string",
      required: true,
      description: "Find it with resource=Site, operation=Search or Get Root.",
      displayOptions: {
        show: {
          operation: [
            "site_get", "list_get_many", "list_get", "list_get_columns",
            "item_create", "item_get", "item_get_many", "item_update", "item_delete",
            "file_get_many", "file_upload",
          ],
        },
      },
    },
    {
      name: "list_id",
      displayName: "List",
      type: "string",
      required: true,
      description: "List ID or display name.",
      displayOptions: {
        show: {
          operation: [
            "list_get", "list_get_columns",
            "item_create", "item_get", "item_get_many", "item_update", "item_delete",
          ],
        },
      },
    },
    {
      name: "item_id",
      displayName: "Item ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["item_get", "item_update", "item_delete"] } },
    },
    {
      name: "fields",
      displayName: "Fields",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Column-value object for the list item.",
      displayOptions: { show: { operation: ["item_create", "item_update"] } },
    },
    {
      name: "query",
      displayName: "Search",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["site_search"] } },
    },
    {
      name: "filter",
      displayName: "Filter (OData)",
      type: "string",
      required: false,
      placeholder: "fields/Status eq 'Abierto'",
      description: "Raw $filter over the item fields. Some filters need the ConsistencyLevel header on SharePoint.",
      displayOptions: { show: { operation: ["item_get_many"] } },
    },
    {
      name: "filename",
      displayName: "File Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["file_upload"] } },
    },
    {
      name: "content",
      displayName: "Content",
      type: "string",
      required: true,
      typeOptions: { rows: 6 },
      description: "Text content. For binary assets use the DYPAI Storage node instead.",
      displayOptions: { show: { operation: ["file_upload"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: {
        show: { operation: ["site_search", "list_get_many", "item_get_many", "file_get_many"] },
      },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = getGraphAccessToken(ctx.credentials);

    const api = (method: string, path: string, body?: any, query?: Record<string, any>, headers?: Record<string, string>) =>
      graphApi(SHAREPOINT_SPEC, token, method, path, body, query, headers);

    const site = () => `/sites/${encodeURIComponent(i.site_id)}`;
    const list = () => `${site()}/lists/${encodeURIComponent(i.list_id)}`;

    const collect = async (key: string, path: string, query?: Record<string, any>, headers?: Record<string, string>) => {
      const res = await api("GET", path, undefined, { $top: limit ?? 50, ...query }, headers);
      const items = Array.isArray(res.value) ? res.value : [];
      return { [key]: items, total: items.length };
    };

    switch (operation) {
      // ── Sites ────────────────────────────────────────────
      case "site_search":
        return collect("sites", "/sites", { search: i.query });

      case "site_get_root":
        return api("GET", "/sites/root");

      case "site_get":
        return api("GET", site());

      // ── Lists ────────────────────────────────────────────
      case "list_get_many":
        return collect("lists", `${site()}/lists`);

      case "list_get":
        return api("GET", list());

      case "list_get_columns":
        return collect("columns", `${list()}/columns`);

      // ── List items ───────────────────────────────────────
      case "item_create":
        return api("POST", `${list()}/items`, { fields: parseJson(i.fields, "fields") });

      case "item_get":
        // expand=fields or the item comes back without any column values.
        return api("GET", `${list()}/items/${encodeURIComponent(i.item_id)}`, undefined, { $expand: "fields" });

      case "item_get_many":
        return collect(
          "items",
          `${list()}/items`,
          { $expand: "fields", ...(i.filter ? { $filter: i.filter } : {}) },
          // SharePoint requires this for most $filter expressions over fields.
          i.filter ? { ConsistencyLevel: "eventual" } : undefined,
        );

      case "item_update":
        // Columns live under /fields; PATCHing the item itself does not update them.
        return api("PATCH", `${list()}/items/${encodeURIComponent(i.item_id)}/fields`,
          parseJson(i.fields, "fields"));

      case "item_delete":
        await api("DELETE", `${list()}/items/${encodeURIComponent(i.item_id)}`);
        return { ok: true, id: i.item_id };

      // ── Files (default document library) ─────────────────
      case "file_get_many":
        return collect("files", `${site()}/drive/root/children`);

      case "file_upload":
        return api(
          "PUT",
          `${site()}/drive/root:/${encodeURIComponent(i.filename)}:/content`,
          i.content,
          undefined,
          { "Content-Type": "text/plain" },
        );

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];
    if (["item_create", "item_update"].includes(params.operation)
      && typeof params.fields === "string" && params.fields.trim()) {
      try {
        JSON.parse(params.fields);
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'fields' is not valid JSON." });
      }
    }
    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("InvalidAuthenticationToken") || msg.includes("(401)")) {
      return "Microsoft rejected the token. Reconnect your Microsoft account.";
    }
    if (msg.includes("(403)")) return "Missing permissions. SharePoint needs the Sites.ReadWrite.All scope.";
    if (msg.includes("(404)")) return "Site, list or item not found. Check the IDs.";
    if (msg.includes("(400)") && msg.includes("filter")) {
      return "SharePoint rejected the $filter. Filters over fields often need an indexed column.";
    }
    if (msg.includes("(429)")) return "Microsoft Graph throttled the request. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    has_site_id: Boolean(input.site_id),
  }),
});
