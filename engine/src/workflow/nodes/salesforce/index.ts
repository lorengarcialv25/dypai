import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

const API_VERSION = "v61.0";

// ─── Credentials ─────────────────────────────────────────────────

export const SalesforceCredentials = defineCredentials({
  name: "salesforce",
  display_name: "Salesforce",
  description: "Connect a Salesforce org through OAuth2.",
  logo_url: "https://static.dypai.es/icons/salesforce.png?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    client_mode: "user",
    auth_url: "https://login.salesforce.com/services/oauth2/authorize",
    token_url: "https://login.salesforce.com/services/oauth2/token",
    scopes: ["api", "refresh_token", "offline_access"],
  },
  schema_json: {
    properties: [
      {
        name: "instance_url",
        displayName: "Instance URL",
        type: "string",
        required: false,
        description: "Filled in by the OAuth flow. Set it manually only for a sandbox with a custom domain.",
        placeholder: "https://miempresa.my.salesforce.com",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

export function resolveInstanceUrl(credentials: Record<string, any>): string {
  // The OAuth token response carries instance_url; that is the org's real host
  // and using login.salesforce.com for data calls would fail.
  const url = credentials?.instance_url || credentials?.oauthTokenData?.instance_url;
  if (!url) {
    throw new Error("Salesforce instance URL is missing. Reconnect the account so the OAuth flow can supply it.");
  }
  return String(url).trim().replace(/\/+$/, "");
}

const SF_SPEC: ConnectorSpec = {
  name: "Salesforce",
  baseUrl: (creds) => `${resolveInstanceUrl(creds)}/services/data/${API_VERSION}`,
  auth: { type: "bearer", field: "access_token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const b = res.body;
    // Salesforce returns an ARRAY of errors, not an object.
    const first = Array.isArray(b) ? b[0] : b;
    const detail = first && typeof first === "object"
      ? `${first.errorCode ?? ""}${first.errorCode ? ": " : ""}${first.message ?? JSON.stringify(first)}`
      : first;
    return `Salesforce API error (${res.status}): ${detail}`;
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

export const SalesforceNode = defineNode({
  type: "salesforce",
  displayName: "Salesforce",
  description: "Query and modify Salesforce records with SOQL and the REST API.",
  icon: "https://static.dypai.es/icons/salesforce.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/salesforce.png?v=20260812",
  color: "#00A1E0",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "salesforce", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Query (SOQL)", value: "query" },
        { name: "Search (SOSL)", value: "search" },
        { name: "Create Record", value: "record_create" },
        { name: "Get Record", value: "record_get" },
        { name: "Update Record", value: "record_update" },
        { name: "Upsert by External ID", value: "record_upsert" },
        { name: "Delete Record", value: "record_delete" },
        { name: "Describe Object", value: "object_describe" },
      ],
      default: "query",
      required: true,
    },
    {
      name: "sobject",
      displayName: "Object",
      type: "string",
      required: true,
      placeholder: "Account",
      description: "API name of the sObject, e.g. Account, Contact, Opportunity, or a custom My_Object__c.",
      displayOptions: {
        show: {
          operation: [
            "record_create", "record_get", "record_update",
            "record_upsert", "record_delete", "object_describe",
          ],
        },
      },
    },
    {
      name: "record_id",
      displayName: "Record ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["record_get", "record_update", "record_delete"] } },
    },
    {
      name: "external_field",
      displayName: "External ID Field",
      type: "string",
      required: true,
      placeholder: "External_Id__c",
      displayOptions: { show: { operation: ["record_upsert"] } },
    },
    {
      name: "external_value",
      displayName: "External ID Value",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["record_upsert"] } },
    },
    {
      name: "data",
      displayName: "Fields",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Field-value object, e.g. {"Name":"Acme","Industry":"Technology"}.',
      displayOptions: { show: { operation: ["record_create", "record_update", "record_upsert"] } },
    },
    {
      name: "query",
      displayName: "SOQL",
      type: "string",
      required: true,
      renderMode: "raw",
      typeOptions: { widget: "code_editor", language: "sql", rows: 6 },
      placeholder: "SELECT Id, Name FROM Account WHERE Industry = 'Technology'",
      displayOptions: { show: { operation: ["query"] } },
    },
    {
      name: "query",
      displayName: "SOSL",
      type: "string",
      required: true,
      renderMode: "raw",
      typeOptions: { rows: 3 },
      placeholder: "FIND {Acme} IN ALL FIELDS RETURNING Account(Id, Name)",
      displayOptions: { show: { operation: ["search"] } },
    },
    {
      name: "fields",
      displayName: "Fields",
      type: "string",
      required: false,
      placeholder: "Id,Name,Industry",
      description: "Comma-separated fields to return. Empty returns all.",
      displayOptions: { show: { operation: ["record_get"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 200,
      description: "Stops paging once this many records have been collected.",
      displayOptions: { show: { operation: ["query"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const creds = ctx.credentials || {};
    if (!creds.access_token) {
      throw new Error("Salesforce access token is missing. Reconnect the account.");
    }

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(SF_SPEC, { method, path, body, query }, creds);

    switch (operation) {
      case "query": {
        const max = Number(limit ?? 200) || 200;
        let res = await api("GET", "/query", undefined, { q: i.query });
        const records: any[] = [...(res.records ?? [])];

        // SOQL pages at 2000 records; nextRecordsUrl is an absolute path that
        // already includes /services/data, so it is called as a full URL.
        while (res.nextRecordsUrl && records.length < max) {
          res = await callConnector(
            SF_SPEC,
            { method: "GET", path: `${resolveInstanceUrl(creds)}${res.nextRecordsUrl}` },
            creds,
          );
          records.push(...(res.records ?? []));
        }

        const sliced = records.slice(0, max);
        return { records: sliced, total: sliced.length, total_size: res.totalSize ?? sliced.length };
      }

      case "search": {
        const res = await api("GET", "/search", undefined, { q: i.query });
        const items = res.searchRecords ?? [];
        return { records: items, total: items.length };
      }

      case "record_create": {
        const res = await api("POST", `/sobjects/${encodeURIComponent(i.sobject)}`, parseJson(i.data, "data"));
        return { id: res.id, success: res.success !== false, sobject: i.sobject };
      }

      case "record_get":
        return api(
          "GET",
          `/sobjects/${encodeURIComponent(i.sobject)}/${encodeURIComponent(i.record_id)}`,
          undefined,
          i.fields ? { fields: i.fields } : undefined,
        );

      case "record_update":
        // Salesforce answers PATCH with 204 and no body.
        await api(
          "PATCH",
          `/sobjects/${encodeURIComponent(i.sobject)}/${encodeURIComponent(i.record_id)}`,
          parseJson(i.data, "data"),
        );
        return { ok: true, id: i.record_id, sobject: i.sobject };

      case "record_upsert": {
        const res = await api(
          "PATCH",
          `/sobjects/${encodeURIComponent(i.sobject)}/${encodeURIComponent(i.external_field)}/${encodeURIComponent(i.external_value)}`,
          parseJson(i.data, "data"),
        );
        // 201 returns the new id; 204 means an existing record was updated.
        return { ok: true, id: res.id, created: res.created === true, sobject: i.sobject };
      }

      case "record_delete":
        await api("DELETE", `/sobjects/${encodeURIComponent(i.sobject)}/${encodeURIComponent(i.record_id)}`);
        return { ok: true, id: i.record_id, sobject: i.sobject };

      case "object_describe":
        return api("GET", `/sobjects/${encodeURIComponent(i.sobject)}/describe`);

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (typeof params.data === "string" && params.data.trim()
      && ["record_create", "record_update", "record_upsert"].includes(params.operation)) {
      try {
        const parsed = JSON.parse(params.data);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          issues.push({ error: "invalid_parameter", detail: "'data' must be a JSON object of field-value pairs." });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'data' is not valid JSON." });
      }
    }

    if (params.operation === "query" && typeof params.query === "string" && params.query.trim()) {
      if (!/^\s*select\b/i.test(params.query)) {
        issues.push({ error: "invalid_parameter", detail: "SOQL queries must start with SELECT. Use Search for SOSL." });
      }
    }

    if (params.operation === "search" && typeof params.query === "string" && params.query.trim()) {
      if (!/^\s*find\b/i.test(params.query)) {
        issues.push({ error: "invalid_parameter", detail: "SOSL searches must start with FIND. Use Query for SOQL." });
      }
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("INVALID_SESSION_ID") || msg.includes("401")) {
      return "Salesforce session expired. Reconnect the account.";
    }
    if (msg.includes("INVALID_FIELD")) return "A field name does not exist on that object. Use Describe Object to list valid API names.";
    if (msg.includes("INVALID_TYPE") || msg.includes("NOT_FOUND")) return "That sObject does not exist, or the user cannot see it.";
    if (msg.includes("REQUIRED_FIELD_MISSING")) return "A required field is missing from 'data'.";
    if (msg.includes("DUPLICATES_DETECTED")) return "Salesforce duplicate rules blocked the record.";
    if (msg.includes("INSUFFICIENT_ACCESS")) return "The user lacks permission on that object or record.";
    if (msg.includes("REQUEST_LIMIT_EXCEEDED")) return "The org's daily API request limit is exhausted.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({ operation: input.operation, sobject: input.sobject }),
});
