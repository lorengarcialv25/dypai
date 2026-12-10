import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const WordPressCredentials = defineCredentials({
  name: "wordpress",
  display_name: "WordPress",
  description: "Site URL, username and application password for the WordPress REST API.",
  logo_url: "https://static.dypai.es/icons/wordpress.png?v=20260812",
  schema_json: {
    properties: [
      { name: "url", displayName: "Site URL", type: "string", required: true, placeholder: "https://miblog.com" },
      { name: "username", displayName: "User", type: "string", required: true, placeholder: "admin" },
      { name: "password", displayName: "Application Password", type: "string", required: true, description: "Generate it in WordPress → Users → Profile → Application Passwords. Not the login password.", placeholder: "xxxx xxxx xxxx xxxx" },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

export function normalizeUrl(url: string): string {
  if (!url) throw new Error("WordPress credential is missing the site URL.");
  return String(url).trim().replace(/\/+$/, "").replace(/\/wp-json(\/wp\/v2)?$/, "");
}

const WP_SPEC: ConnectorSpec = {
  name: "WordPress",
  baseUrl: (creds) => `${normalizeUrl(creds.url)}/wp-json/wp/v2`,
  auth: { type: "basic", field: "basic" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const b = res.body;
    const detail = b && typeof b === "object" ? (b.message || JSON.stringify(b)) : b;
    const code = b?.code ? ` [${b.code}]` : "";
    return `WordPress API error (${res.status})${code}: ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

const RESOURCE_PATHS: Record<string, string> = {
  post: "posts",
  page: "pages",
  user: "users",
  category: "categories",
  tag: "tags",
  comment: "comments",
};

function compact<T extends Record<string, any>>(obj: T): Partial<T> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== "") out[k] = v;
  return out as Partial<T>;
}

function toIdArray(value: any): number[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const ids = raw.map((v) => parseInt(String(v).trim(), 10)).filter((n) => !Number.isNaN(n));
  return ids.length ? ids : undefined;
}

// ─── Node Definition ─────────────────────────────────────────────

export const WordPressNode = defineNode({
  type: "wordpress",
  displayName: "WordPress",
  description: "Create, read and update WordPress posts, pages, categories and comments.",
  icon: "https://static.dypai.es/icons/wordpress.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/wordpress.png?v=20260812",
  color: "#21759B",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "wordpress", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Post", value: "post" },
        { name: "Page", value: "page" },
        { name: "Category", value: "category" },
        { name: "Tag", value: "tag" },
        { name: "Comment", value: "comment" },
        { name: "User", value: "user" },
      ],
      default: "post",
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
      displayName: "Title",
      type: "string",
      required: true,
      description: "For categories, tags and users this is the name.",
      displayOptions: { show: { operation: ["create"] } },
    },
    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["update"] } },
    },
    {
      name: "content",
      displayName: "Content",
      type: "string",
      required: false,
      typeOptions: { rows: 8 },
      description: "HTML body of the post or page.",
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "excerpt",
      displayName: "Excerpt",
      type: "string",
      required: false,
      typeOptions: { rows: 2 },
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "status",
      displayName: "Status",
      type: "options",
      options: [
        { name: "Draft", value: "draft" },
        { name: "Published", value: "publish" },
        { name: "Pending Review", value: "pending" },
        { name: "Private", value: "private" },
      ],
      default: "draft",
      description: "Defaults to draft so nothing goes live by accident.",
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "categories",
      displayName: "Category IDs",
      type: "string",
      required: false,
      description: "Comma-separated numeric IDs.",
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "tags",
      displayName: "Tag IDs",
      type: "string",
      required: false,
      description: "Comma-separated numeric IDs.",
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "slug",
      displayName: "Slug",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create", "update"] } },
    },
    {
      name: "search",
      displayName: "Search",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["get_many"] } },
    },
    {
      name: "status_filter",
      displayName: "Status Filter",
      type: "string",
      required: false,
      placeholder: "publish",
      description: "Comma-separated statuses. Anything other than publish needs an authenticated user.",
      displayOptions: { show: { operation: ["get_many"] } },
    },
    {
      name: "force_delete",
      displayName: "Delete Permanently",
      type: "boolean",
      default: false,
      description: "Off moves the item to the trash; on deletes it for good.",
      displayOptions: { show: { operation: ["delete"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 20,
      description: "WordPress caps a single page at 100.",
      displayOptions: { show: { operation: ["get_many"] } },
    },
    {
      name: "page",
      displayName: "Page",
      type: "number",
      default: 1,
      displayOptions: { show: { operation: ["get_many"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, resource, limit } = i;
    const creds = ctx.credentials || {};
    if (!creds.url || !creds.username || !creds.password) {
      throw new Error("WordPress credential is incomplete — site URL, user and application password are required.");
    }
    // Application passwords are shown with spaces for readability; WordPress
    // accepts them either way, but stripping avoids a surprising 401.
    const basic = btoa(`${creds.username}:${String(creds.password).replace(/\s+/g, "")}`);

    const path = RESOURCE_PATHS[resource];
    if (!path) throw new Error(`Unknown resource: ${resource}`);

    const api = (method: string, p: string, body?: any, query?: Record<string, any>) =>
      callConnector(WP_SPEC, { method, path: p, body, query }, { ...creds, basic });

    const payload = () => {
      // Taxonomies and users use `name`; posts, pages and comments use `title`.
      const isTaxonomy = ["category", "tag", "user"].includes(resource);
      return compact({
        ...(isTaxonomy ? { name: i.title } : { title: i.title }),
        content: i.content,
        excerpt: i.excerpt,
        slug: i.slug,
        status: ["post", "page"].includes(resource) ? i.status : undefined,
        categories: resource === "post" ? toIdArray(i.categories) : undefined,
        tags: resource === "post" ? toIdArray(i.tags) : undefined,
      });
    };

    switch (operation) {
      case "create":
        return api("POST", `/${path}`, payload());

      case "get":
        return api("GET", `/${path}/${encodeURIComponent(i.record_id)}`);

      case "get_many": {
        const query: Record<string, any> = {
          per_page: Math.min(Number(limit ?? 20) || 20, 100),
          page: Number(i.page ?? 1) || 1,
        };
        if (i.search) query.search = i.search;
        if (i.status_filter && ["post", "page"].includes(resource)) query.status = i.status_filter;

        const res = await api("GET", `/${path}`, undefined, query);
        const items = Array.isArray(res) ? res : [];
        return { items, total: items.length };
      }

      case "update": {
        const body = payload();
        if (Object.keys(body).length === 0) {
          throw new Error("update needs at least one field to change.");
        }
        return api("POST", `/${path}/${encodeURIComponent(i.record_id)}`, body);
      }

      case "delete": {
        // Posts and pages go to the trash unless force is set; taxonomies have
        // no trash and REQUIRE force, so it is always sent for them.
        const needsForce = ["category", "tag", "user"].includes(resource);
        const res = await api("DELETE", `/${path}/${encodeURIComponent(i.record_id)}`, undefined,
          needsForce || i.force_delete ? { force: true } : undefined);
        return {
          ok: true,
          id: i.record_id,
          permanently_deleted: needsForce || i.force_delete === true,
          previous: res?.previous,
        };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "update") {
      const touches = ["title", "content", "excerpt", "slug", "status", "categories", "tags"];
      if (!touches.some((k) => params[k] !== undefined && params[k] !== "")) {
        issues.push({
          error: "parameter_missing",
          detail: "update needs at least one field to change (title, content, status, categories…).",
        });
      }
    }

    for (const field of ["categories", "tags"]) {
      const raw = params[field];
      if (typeof raw === "string" && raw.trim() && !/^[\d\s,]+$/.test(raw)) {
        issues.push({
          error: "invalid_parameter",
          detail: `'${field}' takes numeric IDs, not names. Use the Category or Tag resource to look them up.`,
        });
      }
    }

    if (params.operation === "delete" && ["category", "tag", "user"].includes(params.resource)
      && params.force_delete === false) {
      issues.push({
        error: "invalid_parameter",
        detail: `WordPress has no trash for ${params.resource}s — deleting one is always permanent.`,
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401") || msg.includes("incorrect_password")) {
      return "WordPress rejected the credentials. Use an application password, not the account password.";
    }
    if (msg.includes("rest_forbidden") || msg.includes("403")) return "The user lacks permission for this action.";
    if (msg.includes("rest_no_route") || msg.includes("404")) {
      return "Endpoint not found. Check the site URL and that the REST API is not disabled by a plugin.";
    }
    if (msg.includes("rest_invalid_param")) return "WordPress rejected a parameter — check IDs and status values.";
    if (msg.includes("rest_cannot_create")) return "The user cannot create this content type.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    status: input.status,
  }),
});
