import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const MondayCredentials = defineCredentials({
  name: "monday",
  display_name: "Monday.com API Token",
  description: "Personal API token for monday.com.",
  logo_url: "https://static.dypai.es/icons/monday.png?v=20260812",
  schema_json: {
    properties: [
      { name: "apiToken", displayName: "API Token", type: "string", required: true, description: "Find it in monday.com → Avatar → Developers → My access tokens.", placeholder: "eyJhbGci..." },
    ],
  },
});

const MONDAY_SPEC: ConnectorSpec = {
  name: "Monday.com",
  baseUrl: "https://api.monday.com/v2",
  auth: { type: "header", field: "apiToken", name: "Authorization" },
  defaultHeaders: { "Content-Type": "application/json", "API-Version": "2024-10" },
  isError: (res) => {
    if (!res.ok) {
      const b = res.body;
      const detail = b && typeof b === "object" ? (b.error_message || b.errors || JSON.stringify(b)) : b;
      return `Monday.com API error (${res.status}): ${detail}`;
    }
    // GraphQL reports failures inside a 200 response.
    const errors = res.body?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      return `Monday.com GraphQL error: ${errors.map((e: any) => e.message).join("; ")}`;
    }
    return null;
  },
  mapResponse: (body) => body?.data ?? body,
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

export const MondayNode = defineNode({
  type: "monday",
  displayName: "Monday.com",
  description: "Create and update boards, groups and items in monday.com.",
  icon: "https://static.dypai.es/icons/monday.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/monday.png?v=20260812",
  color: "#FF3D57",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "monday", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create Item", value: "item_create" },
        { name: "Get Item", value: "item_get" },
        { name: "Get Board Items", value: "item_get_many" },
        { name: "Update Item Columns", value: "item_update" },
        { name: "Move Item to Group", value: "item_move" },
        { name: "Delete Item", value: "item_delete" },
        { name: "Add Update (comment)", value: "item_add_update" },
        { name: "Get Boards", value: "board_get_many" },
        { name: "Get Board Columns", value: "board_columns" },
        { name: "Run Raw GraphQL", value: "raw_query" },
      ],
      default: "item_get_many",
      required: true,
    },
    {
      name: "board_id",
      displayName: "Board ID",
      type: "string",
      required: true,
      displayOptions: {
        show: { operation: ["item_create", "item_get_many", "item_update", "board_columns"] },
      },
    },
    {
      name: "item_id",
      displayName: "Item ID",
      type: "string",
      required: true,
      displayOptions: {
        show: { operation: ["item_get", "item_update", "item_move", "item_delete", "item_add_update"] },
      },
    },
    {
      name: "group_id",
      displayName: "Group ID",
      type: "string",
      required: false,
      description: "Group to create the item in. Empty uses the board's default group.",
      displayOptions: { show: { operation: ["item_create"] } },
    },
    {
      name: "group_id",
      displayName: "Group ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["item_move"] } },
    },
    {
      name: "item_name",
      displayName: "Item Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["item_create"] } },
    },
    {
      name: "column_values",
      displayName: "Column Values",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Object keyed by column ID, e.g. {"status":{"label":"Done"},"text":"hola"}.',
      displayOptions: { show: { operation: ["item_create"] } },
    },
    {
      name: "column_values",
      displayName: "Column Values",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Object keyed by column ID. Get the IDs with operation=Get Board Columns.',
      displayOptions: { show: { operation: ["item_update"] } },
    },
    {
      name: "body",
      displayName: "Text",
      type: "string",
      required: true,
      typeOptions: { rows: 3 },
      displayOptions: { show: { operation: ["item_add_update"] } },
    },
    {
      name: "query",
      displayName: "GraphQL Query",
      type: "string",
      required: true,
      renderMode: "raw",
      typeOptions: { widget: "code_editor", language: "graphql", rows: 8 },
      description: "Escape hatch for anything this node does not expose.",
      displayOptions: { show: { operation: ["raw_query"] } },
    },
    {
      name: "variables",
      displayName: "Variables",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { operation: ["raw_query"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["item_get_many", "board_get_many"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const creds = ctx.credentials || {};

    /**
     * Everything goes through one POST. Values travel as GraphQL variables so
     * nothing is ever concatenated into the query string — monday's column
     * values are JSON-inside-JSON and would be trivial to break otherwise.
     */
    const gql = (query: string, variables?: Record<string, any>) =>
      callConnector(MONDAY_SPEC, { method: "POST", path: "", body: { query, variables } }, creds);

    const columnsJson = (field: string, required: boolean) => {
      const parsed = parseJson(i[field], field);
      if (parsed === undefined) {
        if (required) throw new Error(`'${field}' is required for this operation.`);
        return undefined;
      }
      if (typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`'${field}' must be an object keyed by column ID.`);
      }
      // The API takes column values as a JSON *string*, not a nested object.
      return JSON.stringify(parsed);
    };

    switch (operation) {
      case "item_create": {
        const res = await gql(
          `mutation ($board: ID!, $group: String, $name: String!, $cols: JSON) {
             create_item (board_id: $board, group_id: $group, item_name: $name, column_values: $cols) {
               id name
             }
           }`,
          {
            board: String(i.board_id),
            group: i.group_id || null,
            name: i.item_name,
            cols: columnsJson("column_values", false) ?? null,
          },
        );
        return res.create_item;
      }

      case "item_get": {
        const res = await gql(
          `query ($ids: [ID!]) {
             items (ids: $ids) { id name state created_at
               group { id title }
               column_values { id text type value }
             }
           }`,
          { ids: [String(i.item_id)] },
        );
        const item = res.items?.[0];
        if (!item) throw new Error("Item not found.");
        return item;
      }

      case "item_get_many": {
        const res = await gql(
          `query ($board: [ID!], $limit: Int!) {
             boards (ids: $board) {
               items_page (limit: $limit) {
                 cursor
                 items { id name state
                   group { id title }
                   column_values { id text type }
                 }
               }
             }
           }`,
          { board: [String(i.board_id)], limit: Number(limit ?? 50) },
        );
        const page = res.boards?.[0]?.items_page;
        const items = page?.items ?? [];
        return { items, total: items.length, cursor: page?.cursor };
      }

      case "item_update": {
        const res = await gql(
          `mutation ($board: ID!, $item: ID!, $cols: JSON!) {
             change_multiple_column_values (board_id: $board, item_id: $item, column_values: $cols) {
               id name
             }
           }`,
          { board: String(i.board_id), item: String(i.item_id), cols: columnsJson("column_values", true) },
        );
        return res.change_multiple_column_values;
      }

      case "item_move": {
        const res = await gql(
          `mutation ($item: ID!, $group: String!) {
             move_item_to_group (item_id: $item, group_id: $group) { id }
           }`,
          { item: String(i.item_id), group: i.group_id },
        );
        return { ok: true, id: res.move_item_to_group?.id ?? i.item_id };
      }

      case "item_delete": {
        const res = await gql(
          `mutation ($item: ID!) { delete_item (item_id: $item) { id } }`,
          { item: String(i.item_id) },
        );
        return { ok: true, id: res.delete_item?.id ?? i.item_id };
      }

      case "item_add_update": {
        const res = await gql(
          `mutation ($item: ID!, $body: String!) {
             create_update (item_id: $item, body: $body) { id body }
           }`,
          { item: String(i.item_id), body: i.body },
        );
        return res.create_update;
      }

      case "board_get_many": {
        const res = await gql(
          `query ($limit: Int!) { boards (limit: $limit) { id name state board_kind } }`,
          { limit: Number(limit ?? 50) },
        );
        const items = res.boards ?? [];
        return { boards: items, total: items.length };
      }

      case "board_columns": {
        const res = await gql(
          `query ($board: [ID!]) { boards (ids: $board) { columns { id title type settings_str } } }`,
          { board: [String(i.board_id)] },
        );
        const cols = res.boards?.[0]?.columns ?? [];
        return { columns: cols, total: cols.length };
      }

      case "raw_query":
        return gql(i.query, parseJson(i.variables, "variables"));

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    for (const field of ["column_values", "variables"]) {
      const raw = params[field];
      if (typeof raw !== "string" || !raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw);
        if (field === "column_values" && (typeof parsed !== "object" || Array.isArray(parsed))) {
          issues.push({ error: "invalid_parameter", detail: "'column_values' must be a JSON object keyed by column ID." });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: `'${field}' is not valid JSON.` });
      }
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401") || msg.includes("Not Authenticated")) return "Monday.com rejected the API token.";
    if (msg.includes("ComplexityException")) return "Query too complex for the monday.com budget. Lower the limit and retry.";
    if (msg.includes("ColumnValueException")) return "A column value does not match its column type. Check the format for that column.";
    if (msg.includes("ResourceNotFoundException") || msg.includes("404")) return "Board, item or group not found. Check the IDs.";
    if (msg.includes("429")) return "Monday.com rate limit reached. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({ operation: input.operation, board_id: input.board_id }),
});
