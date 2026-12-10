import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const NotionCredentials = defineCredentials({
  name: "notion",
  display_name: "Notion",
  description: "Connect to Notion using an internal integration token.",
  logo_url: "https://static.dypai.es/icons/notion.svg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "Integration Token",
        type: "string",
        required: true,
        description:
          "Internal integration token from notion.so/my-integrations",
        placeholder: "ntn_...",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

const BASE_URL = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";

const NOTION_SPEC: ConnectorSpec = {
  name: "Notion",
  baseUrl: BASE_URL,
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const d = res.body;
    return `Notion API error (${res.status}): ${d?.message || d?.code || JSON.stringify(d)}`;
  },
};

async function notionApi(
  token: string,
  path: string,
  method: string = "GET",
  body?: any
): Promise<any> {
  return callConnector(NOTION_SPEC, { method, path, body }, { token });
}

async function notionApiPaginated(
  token: string,
  path: string,
  method: string = "POST",
  body?: any,
  limit?: number
): Promise<any[]> {
  const results: any[] = [];
  let startCursor: string | undefined;
  const pageSize = Math.min(limit || 100, 100);

  do {
    const payload = { ...body, page_size: pageSize, start_cursor: startCursor };
    const data = await notionApi(token, path, method, payload);
    results.push(...(data.results || []));
    startCursor = data.has_more ? data.next_cursor : undefined;

    if (limit && results.length >= limit) {
      return results.slice(0, limit);
    }
  } while (startCursor);

  return results;
}

// ─── Property Helpers ────────────────────────────────────────────

function simplifyPage(page: any): Record<string, any> {
  const result: Record<string, any> = {
    id: page.id,
    created_time: page.created_time,
    last_edited_time: page.last_edited_time,
    url: page.url,
    archived: page.archived,
    icon: page.icon?.emoji || page.icon?.external?.url || null,
    cover: page.cover?.external?.url || null,
  };

  if (page.properties) {
    result.properties = {};
    for (const [key, prop] of Object.entries(page.properties) as any) {
      result.properties[key] = extractPropertyValue(prop);
    }
  }

  return result;
}

function simplifyDatabase(db: any): Record<string, any> {
  return {
    id: db.id,
    title: db.title?.map((t: any) => t.plain_text).join("") || "",
    description: db.description?.map((t: any) => t.plain_text).join("") || "",
    created_time: db.created_time,
    last_edited_time: db.last_edited_time,
    url: db.url,
    archived: db.archived,
    icon: db.icon?.emoji || db.icon?.external?.url || null,
    cover: db.cover?.external?.url || null,
    properties: Object.fromEntries(
      Object.entries(db.properties || {}).map(([key, prop]: [string, any]) => [
        key,
        { type: prop.type, id: prop.id },
      ])
    ),
  };
}

function extractPropertyValue(prop: any): any {
  if (!prop) return null;
  switch (prop.type) {
    case "title":
      return prop.title?.map((t: any) => t.plain_text).join("") || "";
    case "rich_text":
      return prop.rich_text?.map((t: any) => t.plain_text).join("") || "";
    case "number":
      return prop.number;
    case "select":
      return prop.select?.name || null;
    case "multi_select":
      return prop.multi_select?.map((s: any) => s.name) || [];
    case "date":
      return prop.date
        ? { start: prop.date.start, end: prop.date.end }
        : null;
    case "checkbox":
      return prop.checkbox;
    case "url":
      return prop.url;
    case "email":
      return prop.email;
    case "phone_number":
      return prop.phone_number;
    case "formula":
      return prop.formula?.[prop.formula?.type] ?? null;
    case "relation":
      return prop.relation?.map((r: any) => r.id) || [];
    case "rollup":
      return prop.rollup?.[prop.rollup?.type] ?? null;
    case "people":
      return (
        prop.people?.map((p: any) => ({
          id: p.id,
          name: p.name,
          email: p.person?.email,
        })) || []
      );
    case "files":
      return (
        prop.files?.map(
          (f: any) => f.external?.url || f.file?.url || f.name
        ) || []
      );
    case "created_time":
      return prop.created_time;
    case "last_edited_time":
      return prop.last_edited_time;
    case "created_by":
      return { id: prop.created_by?.id, name: prop.created_by?.name };
    case "last_edited_by":
      return {
        id: prop.last_edited_by?.id,
        name: prop.last_edited_by?.name,
      };
    case "status":
      return prop.status?.name || null;
    case "unique_id":
      return prop.unique_id
        ? `${prop.unique_id.prefix || ""}${prop.unique_id.number}`
        : null;
    default:
      return null;
  }
}

function buildPropertyValue(type: string, value: any): any {
  switch (type) {
    case "title":
      return { title: [{ text: { content: String(value) } }] };
    case "rich_text":
      return { rich_text: [{ text: { content: String(value) } }] };
    case "number":
      return { number: Number(value) };
    case "select":
      return { select: { name: String(value) } };
    case "multi_select":
      return {
        multi_select: (Array.isArray(value) ? value : [value]).map(
          (v: string) => ({ name: String(v) })
        ),
      };
    case "date":
      return typeof value === "object"
        ? { date: value }
        : { date: { start: String(value) } };
    case "checkbox":
      return { checkbox: Boolean(value) };
    case "url":
      return { url: String(value) };
    case "email":
      return { email: String(value) };
    case "phone_number":
      return { phone_number: String(value) };
    case "relation":
      return {
        relation: (Array.isArray(value) ? value : [value]).map(
          (id: string) => ({ id })
        ),
      };
    case "status":
      return { status: { name: String(value) } };
    default:
      return value;
  }
}

function extractIdFromUrl(input: string): string {
  if (!input) return input;
  // Handle Notion URLs like https://www.notion.so/Page-Title-abc123def456
  const match = input.match(
    /([a-f0-9]{8}-?[a-f0-9]{4}-?[a-f0-9]{4}-?[a-f0-9]{4}-?[a-f0-9]{12})/i
  );
  if (match) {
    const raw = match[1].replace(/-/g, "");
    return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
  }
  // Try extracting 32-char hex at the end of a URL
  const hexMatch = input.match(/([a-f0-9]{32})\s*$/i);
  if (hexMatch) {
    const raw = hexMatch[1];
    return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
  }
  return input.trim();
}

// ─── Node Definition ─────────────────────────────────────────────

export const NotionNode = defineNode({
  type: "notion",
  displayName: "Notion",
  description:
    "Create, read, update, and search pages and databases in Notion.",
  icon: "https://static.dypai.es/icons/notion.svg",
  logo_url: "https://static.dypai.es/icons/notion.svg",
  color: "#000000",
  version: "0.0.1",
  category: "Data",

  parameters: [
    {
      name: "credential_id",
      displayName: "Notion Credentials",
      type: "credentialsSelect",
      credentialType: "notion",
      required: true,
      visibility: "user",
    },
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      required: true,
      default: "page",
      options: [
        {
          name: "Page",
          value: "page",
          description: "Work with Notion pages.",
        },
        {
          name: "Database",
          value: "database",
          description: "Query and manage Notion databases.",
        },
        {
          name: "Block",
          value: "block",
          description: "Read and append content blocks.",
        },
        {
          name: "Search",
          value: "search",
          description: "Search across pages and databases.",
        },
      ],
      visibility: "both",
    },

    // ── Page Operations ──
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "get",
      options: [
        { name: "Get Page", value: "get", description: "Get a page by ID." },
        {
          name: "Create Page",
          value: "create",
          description: "Create a new page.",
        },
        {
          name: "Update Page",
          value: "update",
          description: "Update page properties.",
        },
        {
          name: "Archive Page",
          value: "archive",
          description: "Archive (soft-delete) a page.",
        },
      ],
      displayOptions: { show: { resource: ["page"] } },
      visibility: "both",
    },

    // ── Database Operations ──
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "query",
      options: [
        {
          name: "Query Database",
          value: "query",
          description: "Get pages from a database with optional filters.",
        },
        {
          name: "Get Database",
          value: "get_db",
          description: "Get database schema/properties.",
        },
        {
          name: "Create Page in Database",
          value: "create_in_db",
          description: "Create a new page inside a database.",
        },
      ],
      displayOptions: { show: { resource: ["database"] } },
      visibility: "both",
    },

    // ── Block Operations ──
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "get_children",
      options: [
        {
          name: "Get Children",
          value: "get_children",
          description: "Get child blocks of a block or page.",
        },
        {
          name: "Append Blocks",
          value: "append",
          description: "Append content blocks to a page or block.",
        },
      ],
      displayOptions: { show: { resource: ["block"] } },
      visibility: "both",
    },

    // ── Search Operation ──
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "search_pages",
      options: [
        {
          name: "Search Pages",
          value: "search_pages",
          description: "Search for pages by title.",
        },
        {
          name: "Search Databases",
          value: "search_databases",
          description: "Search for databases by title.",
        },
      ],
      displayOptions: { show: { resource: ["search"] } },
      visibility: "both",
    },

    // ── Common: IDs ──
    {
      name: "page_id",
      displayName: "Page ID or URL",
      type: "string",
      required: true,
      placeholder: "https://notion.so/Page-abc123... or page ID",
      description: "Notion page ID or URL.",
      displayOptions: {
        show: { resource: ["page", "block"], operation: ["get", "update", "archive", "get_children", "append"] },
      },
      visibility: "both",
    },
    {
      name: "database_id",
      displayName: "Database ID or URL",
      type: "string",
      required: true,
      placeholder: "https://notion.so/db-abc123... or database ID",
      description: "Notion database ID or URL.",
      displayOptions: {
        show: { resource: ["database"] },
      },
      visibility: "both",
    },
    {
      name: "parent_page_id",
      displayName: "Parent Page ID or URL",
      type: "string",
      required: true,
      placeholder: "Parent page ID or URL",
      description: "ID of the parent page.",
      displayOptions: {
        show: { resource: ["page"], operation: ["create"] },
      },
      visibility: "both",
    },

    // ── Page Content ──
    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: true,
      placeholder: "My New Page",
      displayOptions: {
        show: {
          resource: ["page"],
          operation: ["create"],
        },
      },
      visibility: "both",
    },
    {
      name: "properties",
      displayName: "Properties",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description:
        'Properties to set. Format: { "Property Name": { "type": "rich_text", "value": "text" } }',
      displayOptions: {
        show: {
          operation: ["create", "update", "create_in_db"],
        },
      },
      visibility: "both",
    },
    {
      name: "icon",
      displayName: "Icon (emoji)",
      type: "string",
      placeholder: "📄",
      displayOptions: {
        show: {
          operation: ["create", "update", "create_in_db"],
        },
      },
      visibility: "both",
    },

    // ── Block Content ──
    {
      name: "blocks",
      displayName: "Blocks",
      type: "json",
      typeOptions: { widget: "json_editor" },
      required: true,
      description:
        'Content blocks to append. Array of { "type": "paragraph", "text": "..." } or raw Notion block objects.',
      displayOptions: {
        show: { resource: ["block"], operation: ["append"] },
      },
      visibility: "both",
    },

    // ── Database Query ──
    {
      name: "filter",
      displayName: "Filter",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description: "Notion filter object for querying the database.",
      displayOptions: {
        show: { resource: ["database"], operation: ["query"] },
      },
      visibility: "both",
    },
    {
      name: "sorts",
      displayName: "Sorts",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description:
        'Array of sort objects, e.g. [{"property": "Name", "direction": "ascending"}]',
      displayOptions: {
        show: { resource: ["database"], operation: ["query"] },
      },
      visibility: "both",
    },

    // ── Search ──
    {
      name: "query",
      displayName: "Search Query",
      type: "string",
      placeholder: "Meeting notes",
      description: "Text to search for in page/database titles.",
      displayOptions: {
        show: { resource: ["search"] },
      },
      visibility: "both",
    },

    // ── Shared ──
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      description: "Maximum number of results to return.",
      displayOptions: {
        show: {
          operation: [
            "query",
            "get_children",
            "search_pages",
            "search_databases",
          ],
        },
      },
      visibility: "both",
    },
    {
      name: "simplify",
      displayName: "Simplify Output",
      type: "boolean",
      default: true,
      description:
        "Return simplified property values instead of raw Notion objects.",
      displayOptions: {
        show: {
          operation: [
            "get",
            "query",
            "create",
            "update",
            "create_in_db",
            "search_pages",
            "search_databases",
          ],
        },
      },
      visibility: "both",
    },
  ],

  credentials: { type: "notion", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { resource, operation, credential_id, ...params } = ctx.input;
    const token = ctx.credentials?.apiKey;
    if (!token) throw new Error("Notion API token is required.");

    const shouldSimplify = params.simplify !== false;

    // ── Page Operations ──
    if (resource === "page") {
      switch (operation) {
        case "get": {
          const pageId = extractIdFromUrl(params.page_id);
          if (!pageId) throw new Error("Page ID is required.");
          const page = await notionApi(token, `/pages/${pageId}`);
          return shouldSimplify ? simplifyPage(page) : page;
        }

        case "create": {
          const parentId = extractIdFromUrl(params.parent_page_id);
          if (!parentId) throw new Error("Parent page ID is required.");
          if (!params.title) throw new Error("Title is required.");

          const properties: Record<string, any> = {
            title: { title: [{ text: { content: params.title } }] },
          };

          // Add extra properties
          if (params.properties) {
            const extra =
              typeof params.properties === "string"
                ? JSON.parse(params.properties)
                : params.properties;
            for (const [key, def] of Object.entries(extra) as any) {
              properties[key] = buildPropertyValue(
                def.type || "rich_text",
                def.value
              );
            }
          }

          const body: any = {
            parent: { page_id: parentId },
            properties,
          };
          if (params.icon)
            body.icon = { type: "emoji", emoji: params.icon };

          const page = await notionApi(token, "/pages", "POST", body);
          return shouldSimplify ? simplifyPage(page) : page;
        }

        case "update": {
          const pageId = extractIdFromUrl(params.page_id);
          if (!pageId) throw new Error("Page ID is required.");

          const properties: Record<string, any> = {};
          if (params.properties) {
            const props =
              typeof params.properties === "string"
                ? JSON.parse(params.properties)
                : params.properties;
            for (const [key, def] of Object.entries(props) as any) {
              properties[key] = buildPropertyValue(
                def.type || "rich_text",
                def.value
              );
            }
          }

          const body: any = { properties };
          if (params.icon)
            body.icon = { type: "emoji", emoji: params.icon };

          const page = await notionApi(
            token,
            `/pages/${pageId}`,
            "PATCH",
            body
          );
          return shouldSimplify ? simplifyPage(page) : page;
        }

        case "archive": {
          const pageId = extractIdFromUrl(params.page_id);
          if (!pageId) throw new Error("Page ID is required.");
          const page = await notionApi(token, `/pages/${pageId}`, "PATCH", {
            archived: true,
          });
          return shouldSimplify ? simplifyPage(page) : page;
        }

        default:
          throw new Error(`Unknown page operation: ${operation}`);
      }
    }

    // ── Database Operations ──
    if (resource === "database") {
      const dbId = extractIdFromUrl(params.database_id);
      if (!dbId) throw new Error("Database ID is required.");

      switch (operation) {
        case "get_db": {
          const db = await notionApi(token, `/databases/${dbId}`);
          return {
            id: db.id,
            title:
              db.title?.map((t: any) => t.plain_text).join("") || "",
            description:
              db.description?.map((t: any) => t.plain_text).join("") ||
              "",
            url: db.url,
            properties: Object.fromEntries(
              Object.entries(db.properties || {}).map(
                ([key, prop]: [string, any]) => [
                  key,
                  { type: prop.type, id: prop.id },
                ]
              )
            ),
          };
        }

        case "query": {
          const body: any = {};
          if (params.filter) {
            body.filter =
              typeof params.filter === "string"
                ? JSON.parse(params.filter)
                : params.filter;
          }
          if (params.sorts) {
            body.sorts =
              typeof params.sorts === "string"
                ? JSON.parse(params.sorts)
                : params.sorts;
          }

          const results = await notionApiPaginated(
            token,
            `/databases/${dbId}/query`,
            "POST",
            body,
            params.limit
          );

          return {
            results: shouldSimplify
              ? results.map(simplifyPage)
              : results,
            total: results.length,
          };
        }

        case "create_in_db": {
          const properties: Record<string, any> = {};
          if (params.properties) {
            const props =
              typeof params.properties === "string"
                ? JSON.parse(params.properties)
                : params.properties;
            for (const [key, def] of Object.entries(props) as any) {
              properties[key] = buildPropertyValue(
                def.type || "rich_text",
                def.value
              );
            }
          }

          const body: any = {
            parent: { database_id: dbId },
            properties,
          };
          if (params.icon)
            body.icon = { type: "emoji", emoji: params.icon };

          const page = await notionApi(token, "/pages", "POST", body);
          return shouldSimplify ? simplifyPage(page) : page;
        }

        default:
          throw new Error(`Unknown database operation: ${operation}`);
      }
    }

    // ── Block Operations ──
    if (resource === "block") {
      const blockId = extractIdFromUrl(params.page_id);
      if (!blockId) throw new Error("Page/Block ID is required.");

      switch (operation) {
        case "get_children": {
          const allResults: any[] = [];
          let startCursor: string | undefined;
          const pageSize = Math.min(params.limit || 100, 100);

          do {
            const qs = `page_size=${pageSize}${startCursor ? `&start_cursor=${startCursor}` : ""}`;
            const data = await notionApi(
              token,
              `/blocks/${blockId}/children?${qs}`
            );
            allResults.push(...(data.results || []));
            startCursor = data.has_more ? data.next_cursor : undefined;

            if (params.limit && allResults.length >= params.limit) {
              return {
                results: allResults.slice(0, params.limit),
                total: params.limit,
              };
            }
          } while (startCursor);

          return {
            results: allResults,
            total: allResults.length,
          };
        }

        case "append": {
          if (!params.blocks) throw new Error("Blocks content is required.");
          let blocks =
            typeof params.blocks === "string"
              ? JSON.parse(params.blocks)
              : params.blocks;

          if (!Array.isArray(blocks)) blocks = [blocks];

          // Convert simple format to Notion block format
          const notionBlocks = blocks.map((block: any) => {
            // Already a Notion block format
            if (block.object === "block" || block[block.type]) return block;

            // Simple format: { type: "paragraph", text: "Hello" }
            const blockType = block.type || "paragraph";
            const text = block.text || block.content || "";

            switch (blockType) {
              case "paragraph":
                return {
                  object: "block",
                  type: "paragraph",
                  paragraph: {
                    rich_text: [{ text: { content: text } }],
                  },
                };
              case "heading_1":
                return {
                  object: "block",
                  type: "heading_1",
                  heading_1: {
                    rich_text: [{ text: { content: text } }],
                  },
                };
              case "heading_2":
                return {
                  object: "block",
                  type: "heading_2",
                  heading_2: {
                    rich_text: [{ text: { content: text } }],
                  },
                };
              case "heading_3":
                return {
                  object: "block",
                  type: "heading_3",
                  heading_3: {
                    rich_text: [{ text: { content: text } }],
                  },
                };
              case "bulleted_list_item":
                return {
                  object: "block",
                  type: "bulleted_list_item",
                  bulleted_list_item: {
                    rich_text: [{ text: { content: text } }],
                  },
                };
              case "numbered_list_item":
                return {
                  object: "block",
                  type: "numbered_list_item",
                  numbered_list_item: {
                    rich_text: [{ text: { content: text } }],
                  },
                };
              case "to_do":
                return {
                  object: "block",
                  type: "to_do",
                  to_do: {
                    rich_text: [{ text: { content: text } }],
                    checked: block.checked || false,
                  },
                };
              case "code":
                return {
                  object: "block",
                  type: "code",
                  code: {
                    rich_text: [{ text: { content: text } }],
                    language: block.language || "plain text",
                  },
                };
              case "divider":
                return { object: "block", type: "divider", divider: {} };
              default:
                return {
                  object: "block",
                  type: "paragraph",
                  paragraph: {
                    rich_text: [{ text: { content: text } }],
                  },
                };
            }
          });

          const result = await notionApi(
            token,
            `/blocks/${blockId}/children`,
            "PATCH",
            { children: notionBlocks }
          );

          return {
            appended: result.results?.length || 0,
            block_id: blockId,
          };
        }

        default:
          throw new Error(`Unknown block operation: ${operation}`);
      }
    }

    // ── Search ──
    if (resource === "search") {
      const body: any = {};
      if (params.query) body.query = params.query;

      if (operation === "search_pages") {
        body.filter = { property: "object", value: "page" };
      } else if (operation === "search_databases") {
        body.filter = { property: "object", value: "database" };
      }

      body.sort = {
        direction: "descending",
        timestamp: "last_edited_time",
      };

      const results = await notionApiPaginated(
        token,
        "/search",
        "POST",
        body,
        params.limit
      );

      const simplifier =
        operation === "search_databases" ? simplifyDatabase : simplifyPage;

      return {
        results: shouldSimplify ? results.map(simplifier) : results,
        total: results.length,
      };
    }

    throw new Error(`Unknown resource: ${resource}`);
  },
});
