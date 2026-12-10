import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const JiraCredentials = defineCredentials({
  name: "jira",
  display_name: "Jira",
  description: "Site URL, account email and API token for Jira Cloud.",
  logo_url: "https://static.dypai.es/icons/jira.png?v=20260812",
  schema_json: {
    properties: [
      { name: "host", displayName: "Site URL", type: "string", required: true, placeholder: "https://empresa.atlassian.net" },
      { name: "email", displayName: "Account Email", type: "string", required: true, placeholder: "tu@empresa.com" },
      { name: "apiToken", displayName: "API Token", type: "string", required: true, description: "Create it at id.atlassian.com → Security → API tokens.", placeholder: "ATATT..." },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

export function normalizeHost(host: string): string {
  if (!host) throw new Error("Jira credential is missing the site URL.");
  return String(host).trim().replace(/\/+$/, "").replace(/\/rest\/api\/\d+$/, "");
}

const JIRA_SPEC: ConnectorSpec = {
  name: "Jira",
  baseUrl: (creds) => `${normalizeHost(creds.host)}/rest/api/3`,
  // Jira Cloud uses HTTP Basic with email:apiToken; the value is pre-encoded
  // below because the connector's basic scheme takes the base64 as-is.
  auth: { type: "basic", field: "basic" },
  defaultHeaders: { "Content-Type": "application/json", Accept: "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const b = res.body;
    let detail: any = b;
    if (b && typeof b === "object") {
      detail = Array.isArray(b.errorMessages) && b.errorMessages.length
        ? b.errorMessages.join("; ")
        : b.errors && Object.keys(b.errors).length
          ? Object.entries(b.errors).map(([k, v]) => `${k}: ${v}`).join("; ")
          : (b.message || JSON.stringify(b));
    }
    return `Jira API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

/**
 * Jira Cloud's v3 API takes rich text as Atlassian Document Format, not a
 * string. Plain text is wrapped so authors do not have to build ADF by hand;
 * an object is passed through for anyone who does.
 */
export function toAdf(text: any): any {
  if (text === undefined || text === null || text === "") return undefined;
  if (typeof text === "object") return text;
  return {
    type: "doc",
    version: 1,
    content: String(text).split("\n").map((line) => ({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : [],
    })),
  };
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

function compact<T extends Record<string, any>>(obj: T): Partial<T> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== "") out[k] = v;
  return out as Partial<T>;
}

// ─── Node Definition ─────────────────────────────────────────────

export const JiraNode = defineNode({
  type: "jira",
  displayName: "Jira",
  description: "Create, search and update Jira issues, comments and transitions.",
  icon: "https://static.dypai.es/icons/jira.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/jira.png?v=20260812",
  color: "#0052CC",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "jira", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Issue", value: "issue" },
        { name: "Comment", value: "comment" },
        { name: "Project", value: "project" },
      ],
      default: "issue",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "issue_create" },
        { name: "Get", value: "issue_get" },
        { name: "Search (JQL)", value: "issue_search" },
        { name: "Update", value: "issue_update" },
        { name: "Transition", value: "issue_transition" },
        { name: "Get Transitions", value: "issue_get_transitions" },
        { name: "Delete", value: "issue_delete" },
      ],
      default: "issue_create",
      required: true,
      displayOptions: { show: { resource: ["issue"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Add", value: "comment_create" },
        { name: "Get Many", value: "comment_get_many" },
        { name: "Delete", value: "comment_delete" },
      ],
      default: "comment_create",
      required: true,
      displayOptions: { show: { resource: ["comment"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Many", value: "project_get_many" },
        { name: "Get Issue Types", value: "project_issue_types" },
      ],
      default: "project_get_many",
      required: true,
      displayOptions: { show: { resource: ["project"] } },
    },

    {
      name: "issue_key",
      displayName: "Issue Key",
      type: "string",
      required: true,
      placeholder: "PROJ-123",
      displayOptions: {
        show: {
          operation: [
            "issue_get", "issue_update", "issue_transition", "issue_get_transitions", "issue_delete",
            "comment_create", "comment_get_many", "comment_delete",
          ],
        },
      },
    },
    {
      name: "project_key",
      displayName: "Project Key",
      type: "string",
      required: true,
      placeholder: "PROJ",
      displayOptions: { show: { operation: ["issue_create", "project_issue_types"] } },
    },
    {
      name: "issue_type",
      displayName: "Issue Type",
      type: "string",
      required: true,
      default: "Task",
      description: "Name of the issue type, e.g. Task, Bug, Story.",
      displayOptions: { show: { operation: ["issue_create"] } },
    },
    {
      name: "summary",
      displayName: "Summary",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["issue_create"] } },
    },
    {
      name: "summary",
      displayName: "Summary",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["issue_update"] } },
    },
    {
      name: "description",
      displayName: "Description",
      type: "string",
      required: false,
      typeOptions: { rows: 5 },
      description: "Plain text is converted to Atlassian Document Format automatically.",
      displayOptions: { show: { operation: ["issue_create", "issue_update"] } },
    },
    {
      name: "assignee_id",
      displayName: "Assignee Account ID",
      type: "string",
      required: false,
      description: "Atlassian account ID, not the username.",
      displayOptions: { show: { operation: ["issue_create", "issue_update"] } },
    },
    {
      name: "priority",
      displayName: "Priority",
      type: "string",
      required: false,
      placeholder: "High",
      displayOptions: { show: { operation: ["issue_create", "issue_update"] } },
    },
    {
      name: "labels",
      displayName: "Labels",
      type: "string",
      required: false,
      description: "Comma-separated labels.",
      displayOptions: { show: { operation: ["issue_create", "issue_update"] } },
    },
    {
      name: "custom_fields",
      displayName: "Custom Fields",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Raw fields merged into the request, e.g. {"customfield_10010":"x"}.',
      displayOptions: { show: { operation: ["issue_create", "issue_update"] } },
    },
    {
      name: "jql",
      displayName: "JQL",
      type: "string",
      required: true,
      renderMode: "raw",
      placeholder: 'project = PROJ AND status = "In Progress"',
      typeOptions: { rows: 3 },
      displayOptions: { show: { operation: ["issue_search"] } },
    },
    {
      name: "transition_id",
      displayName: "Transition ID",
      type: "string",
      required: true,
      description: "Get valid IDs with operation=Get Transitions.",
      displayOptions: { show: { operation: ["issue_transition"] } },
    },
    {
      name: "comment",
      displayName: "Comment",
      type: "string",
      required: true,
      typeOptions: { rows: 4 },
      displayOptions: { show: { operation: ["comment_create"] } },
    },
    {
      name: "comment_id",
      displayName: "Comment ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["comment_delete"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: {
        show: { operation: ["issue_search", "comment_get_many", "project_get_many"] },
      },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const creds = ctx.credentials || {};
    if (!creds.email || !creds.apiToken) {
      throw new Error("Jira credential is incomplete — account email and API token are required.");
    }
    const basic = btoa(`${creds.email}:${creds.apiToken}`);

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(JIRA_SPEC, { method, path, body, query }, { ...creds, basic });

    const issueFields = () => {
      const base = compact({
        summary: i.summary,
        description: toAdf(i.description),
        ...(i.assignee_id ? { assignee: { id: i.assignee_id } } : {}),
        ...(i.priority ? { priority: { name: i.priority } } : {}),
        ...(i.labels
          ? { labels: String(i.labels).split(",").map((l) => l.trim()).filter(Boolean) }
          : {}),
      });
      const extra = parseJson(i.custom_fields, "custom_fields");
      return extra && typeof extra === "object" ? { ...base, ...extra } : base;
    };

    switch (operation) {
      case "issue_create":
        return api("POST", "/issue", {
          fields: {
            project: { key: i.project_key },
            issuetype: { name: i.issue_type || "Task" },
            ...issueFields(),
          },
        });

      case "issue_get":
        return api("GET", `/issue/${encodeURIComponent(i.issue_key)}`);

      case "issue_search": {
        // v3 replaced /search with the token-paginated /search/jql.
        const res = await api("GET", "/search/jql", undefined, {
          jql: i.jql,
          maxResults: limit ?? 50,
          fields: "*navigable",
        });
        const items = Array.isArray(res.issues) ? res.issues : [];
        return { issues: items, total: items.length, next_page_token: res.nextPageToken };
      }

      case "issue_update": {
        const fields = issueFields();
        if (Object.keys(fields).length === 0) {
          throw new Error("issue_update needs at least one field to change.");
        }
        await api("PUT", `/issue/${encodeURIComponent(i.issue_key)}`, { fields });
        // Jira answers 204 with no body; echo the key so it can be referenced.
        return { ok: true, key: i.issue_key };
      }

      case "issue_transition":
        await api("POST", `/issue/${encodeURIComponent(i.issue_key)}/transitions`, {
          transition: { id: String(i.transition_id) },
        });
        return { ok: true, key: i.issue_key, transition_id: i.transition_id };

      case "issue_get_transitions": {
        const res = await api("GET", `/issue/${encodeURIComponent(i.issue_key)}/transitions`);
        const items = Array.isArray(res.transitions) ? res.transitions : [];
        return { transitions: items, total: items.length };
      }

      case "issue_delete":
        await api("DELETE", `/issue/${encodeURIComponent(i.issue_key)}`);
        return { ok: true, key: i.issue_key };

      case "comment_create":
        return api("POST", `/issue/${encodeURIComponent(i.issue_key)}/comment`, {
          body: toAdf(i.comment),
        });

      case "comment_get_many": {
        const res = await api("GET", `/issue/${encodeURIComponent(i.issue_key)}/comment`, undefined, {
          maxResults: limit ?? 50,
        });
        const items = Array.isArray(res.comments) ? res.comments : [];
        return { comments: items, total: items.length };
      }

      case "comment_delete":
        await api("DELETE", `/issue/${encodeURIComponent(i.issue_key)}/comment/${encodeURIComponent(i.comment_id)}`);
        return { ok: true, id: i.comment_id };

      case "project_get_many": {
        const res = await api("GET", "/project/search", undefined, { maxResults: limit ?? 50 });
        const items = Array.isArray(res.values) ? res.values : [];
        return { projects: items, total: items.length };
      }

      case "project_issue_types": {
        const res = await api("GET", "/issue/createmeta", undefined, {
          projectKeys: i.project_key,
          expand: "projects.issuetypes",
        });
        const types = res.projects?.[0]?.issuetypes ?? [];
        return { issue_types: types, total: types.length };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "issue_update") {
      const touches = ["summary", "description", "assignee_id", "priority", "labels", "custom_fields"];
      if (!touches.some((k) => params[k] !== undefined && params[k] !== "")) {
        issues.push({
          error: "parameter_missing",
          detail: "issue_update needs at least one field to change (summary, description, assignee, priority, labels…).",
        });
      }
    }

    if (typeof params.custom_fields === "string" && params.custom_fields.trim()) {
      try {
        JSON.parse(params.custom_fields);
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'custom_fields' is not valid JSON." });
      }
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Jira rejected the credentials. Check the account email and API token.";
    if (msg.includes("403")) return "The account lacks permission for this project or action.";
    if (msg.includes("404")) return "Issue or project not found. Check the key.";
    if (msg.includes("issuetype")) return "That issue type does not exist in the project. Use Get Issue Types to list valid ones.";
    if (msg.toLowerCase().includes("jql")) return "The JQL query was rejected by Jira. Check field names and quoting.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    project_key: input.project_key,
  }),
});
