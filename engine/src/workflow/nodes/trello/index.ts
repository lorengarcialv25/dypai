import { defineCredentials, defineNode } from "../types";
import type {
  DypaiParameter,
  NodeExecutionContext,
  NodeValidationIssue,
} from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

type TrelloHttpMethod = "GET" | "POST" | "PUT" | "DELETE";

type TrelloRequestArgs = {
  creds: Record<string, any>;
  method: TrelloHttpMethod;
  endpoint: string;
  query?: Record<string, any>;
  body?: Record<string, any>;
};

const BASE_URL = "https://api.trello.com/1";

const BOARD_OPERATIONS = [
  "board_create",
  "board_get",
  "board_update",
  "board_delete",
  "board_list",
  "board_get_lists",
];

const LIST_OPERATIONS = [
  "list_create",
  "list_get",
  "list_get_cards",
  "list_archive",
  "list_update",
];

const CARD_OPERATIONS = [
  "card_create",
  "card_get",
  "card_update",
  "card_delete",
];

const COMMENT_OPERATIONS = [
  "comment_create",
  "comment_delete",
  "comment_update",
];

const LABEL_OPERATIONS = [
  "label_create",
  "label_list",
  "label_add",
  "label_remove",
  "label_delete",
];

const CHECKLIST_OPERATIONS = [
  "checklist_create",
  "checklist_add_item",
  "checklist_complete_item",
  "checklist_delete",
  "checklist_list",
];

const ATTACHMENT_OPERATIONS = [
  "attachment_add",
  "attachment_list",
  "attachment_delete",
];

const MEMBER_OPERATIONS = ["member_list", "member_add", "member_remove"];

const UPDATE_FIELD_LABELS: Record<string, string[]> = {
  board_update: ["Board Name", "Description"],
  list_update: ["List Name"],
  card_update: ["Card Name", "Description", "Due Date", "Label IDs"],
};

function isFilled(value: any): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function cleanObject(input: Record<string, any>): Record<string, any> {
  const output: Record<string, any> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isFilled(value)) continue;
    output[key] = value;
  }
  return output;
}

function appendSearchParam(params: URLSearchParams, key: string, value: any) {
  if (!isFilled(value)) return;
  if (Array.isArray(value)) {
    const joined = value.map((item) => String(item).trim()).filter(Boolean).join(",");
    if (joined) params.set(key, joined);
    return;
  }
  params.set(key, String(value));
}

function toSearchParams(input: Record<string, any>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    appendSearchParam(params, key, value);
  }
  return params;
}

function normalizeDelimitedIds(value: any): string[] {
  if (!isFilled(value)) return [];
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeTrelloId(value: any, kind?: "board" | "card"): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";

  try {
    const url = new URL(raw);
    const parts = url.pathname.split("/").filter(Boolean);

    if (kind === "board") {
      const idx = parts.indexOf("b");
      if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
    }

    if (kind === "card") {
      const idx = parts.indexOf("c");
      if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
    }
  } catch {
    // Raw IDs are valid too.
  }

  return raw;
}

// Trello authenticates with two query params (`key` + `token`), which the
// runtime's auth schemes don't cover — so auth is `none` and the wrapper appends
// them to the query (as before). isError/mapResponse reproduce the original
// parse semantics: empty body -> {}, non-JSON -> { raw: text }, and the
// `message|error|raw` error format.
const TRELLO_SPEC: ConnectorSpec = {
  name: "Trello",
  baseUrl: BASE_URL,
  auth: { type: "none" },
  isError: (res) => {
    if (res.ok) return null;
    const data: any = res.body && typeof res.body === "object" ? res.body : { raw: res.body };
    const message =
      (data && (data.message || data.error || data.raw)) ||
      res.statusText ||
      "Unknown Trello error";
    return `Trello API error (${res.status}): ${message}`;
  },
  mapResponse: (body) => {
    if (body == null) return {};
    if (typeof body === "string") return { raw: body };
    return body;
  },
};

async function trelloApi({
  creds,
  method,
  endpoint,
  query = {},
  body = {},
}: TrelloRequestArgs): Promise<any> {
  const apiKey = creds.apiKey;
  const apiToken = creds.apiToken;
  if (!apiKey || !apiToken) {
    throw new Error("Trello API key and token are required. Please configure credentials.");
  }

  const qs = toSearchParams({ ...cleanObject(query), key: apiKey, token: apiToken });
  const path = `${endpoint.replace(/^\//, "")}?${qs.toString()}`;

  const payload = toSearchParams(cleanObject(body));
  const hasBody = method !== "GET" && payload.toString() !== "";

  return callConnector(TRELLO_SPEC, {
    method,
    path,
    body: hasBody ? payload.toString() : undefined,
    headers: hasBody ? { "Content-Type": "application/x-www-form-urlencoded" } : undefined,
  });
}

function requireParameter(
  issues: NodeValidationIssue[],
  params: Record<string, any>,
  name: string,
  label: string,
) {
  if (isFilled(params[name])) return;
  issues.push({
    error: "parameter_missing",
    detail: `Falta '${name}' (${label}).`,
  });
}

function requireAtLeastOneField(
  issues: NodeValidationIssue[],
  params: Record<string, any>,
  operation: string,
  fieldNames: string[],
) {
  if (fieldNames.some((field) => isFilled(params[field]))) return;
  issues.push({
    error: "invalid_parameter",
    detail: `La operación '${operation}' requiere al menos uno de estos campos: ${UPDATE_FIELD_LABELS[operation].join(", ")}.`,
  });
}

export const TrelloCredentials = defineCredentials({
  name: "trello",
  display_name: "Trello API",
  description: "Trello API Key and Token. Get them from https://trello.com/power-ups/admin",
  logo_url: "https://static.dypai.es/icons/trello.jpeg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "API Key",
        type: "string",
        required: true,
        description: "Your Trello API key.",
        placeholder: "Your API key",
      },
      {
        name: "apiToken",
        displayName: "API Token",
        type: "string",
        required: true,
        description: "Your Trello API token (generated after authorizing the key).",
        placeholder: "Your API token",
      },
    ],
  },
});

const parameters: DypaiParameter[] = [
  {
    name: "credential_id",
    displayName: "Trello Credentials",
    type: "credentialsSelect",
    credentialType: "trello",
    required: true,
    visibility: "user",
  },
  {
    name: "operation",
    displayName: "Operation",
    type: "options",
    required: true,
    default: "card_create",
    options: [
      { name: "Board: Create", value: "board_create", description: "Create a new board." },
      { name: "Board: Get", value: "board_get", description: "Get board details." },
      { name: "Board: Update", value: "board_update", description: "Update a board." },
      { name: "Board: Delete", value: "board_delete", description: "Delete a board." },
      { name: "Board: List My Boards", value: "board_list", description: "List boards for the authenticated member." },
      { name: "Board: Get Lists", value: "board_get_lists", description: "Get lists inside a board." },
      { name: "List: Create", value: "list_create", description: "Create a new list." },
      { name: "List: Get", value: "list_get", description: "Get list details." },
      { name: "List: Get Cards", value: "list_get_cards", description: "Get cards in a list." },
      { name: "List: Archive / Unarchive", value: "list_archive", description: "Archive or unarchive a list." },
      { name: "List: Update", value: "list_update", description: "Update a list." },
      { name: "Card: Create", value: "card_create", description: "Create a new card." },
      { name: "Card: Get", value: "card_get", description: "Get card details." },
      { name: "Card: Update", value: "card_update", description: "Update a card." },
      { name: "Card: Delete", value: "card_delete", description: "Delete a card." },
      { name: "Comment: Create", value: "comment_create", description: "Add a comment to a card." },
      { name: "Comment: Delete", value: "comment_delete", description: "Delete a comment from a card." },
      { name: "Comment: Update", value: "comment_update", description: "Update an existing comment." },
      { name: "Label: Create", value: "label_create", description: "Create a label on a board." },
      { name: "Label: List", value: "label_list", description: "List labels in a board." },
      { name: "Label: Add To Card", value: "label_add", description: "Attach a label to a card." },
      { name: "Label: Remove From Card", value: "label_remove", description: "Remove a label from a card." },
      { name: "Label: Delete", value: "label_delete", description: "Delete a label." },
      { name: "Checklist: Create", value: "checklist_create", description: "Create a checklist on a card." },
      { name: "Checklist: Add Item", value: "checklist_add_item", description: "Add an item to a checklist." },
      { name: "Checklist: Complete Item", value: "checklist_complete_item", description: "Mark a check item as complete or incomplete." },
      { name: "Checklist: Delete", value: "checklist_delete", description: "Delete a checklist." },
      { name: "Checklist: List", value: "checklist_list", description: "List checklists on a card." },
      { name: "Attachment: Add URL", value: "attachment_add", description: "Attach a URL to a card." },
      { name: "Attachment: List", value: "attachment_list", description: "List attachments on a card." },
      { name: "Attachment: Delete", value: "attachment_delete", description: "Delete an attachment." },
      { name: "Member: List", value: "member_list", description: "List members of a board." },
      { name: "Member: Add", value: "member_add", description: "Add a member to a board." },
      { name: "Member: Remove", value: "member_remove", description: "Remove a member from a board." },
    ],
    visibility: "both",
  },
  {
    name: "board_id",
    displayName: "Board ID or URL",
    type: "string",
    required: true,
    placeholder: "https://trello.com/b/abc12345/my-board",
    description: "Board ID or Trello board URL.",
    displayOptions: {
      show: {
        operation: [
          "board_get",
          "board_update",
          "board_delete",
          "board_get_lists",
          "list_create",
          "label_create",
          "label_list",
          "member_list",
          "member_add",
          "member_remove",
        ],
      },
    },
    visibility: "both",
  },
  {
    name: "list_id",
    displayName: "List ID",
    type: "string",
    required: true,
    placeholder: "Trello list ID",
    displayOptions: {
      show: {
        operation: [
          "list_get",
          "list_get_cards",
          "list_archive",
          "list_update",
          "card_create",
        ],
      },
    },
    visibility: "both",
  },
  {
    name: "card_id",
    displayName: "Card ID or URL",
    type: "string",
    required: true,
    placeholder: "https://trello.com/c/abc12345/my-card",
    description: "Card ID or Trello card URL.",
    displayOptions: {
      show: {
        operation: [
          "card_get",
          "card_update",
          "card_delete",
          ...COMMENT_OPERATIONS,
          "checklist_create",
          "checklist_complete_item",
          "checklist_list",
          ...ATTACHMENT_OPERATIONS,
          "label_add",
          "label_remove",
        ],
      },
    },
    visibility: "both",
  },
  {
    name: "board_name",
    displayName: "Board Name",
    type: "string",
    displayOptions: {
      show: {
        operation: ["board_create", "board_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "board_description",
    displayName: "Description",
    type: "string",
    typeOptions: { rows: 4 },
    displayOptions: {
      show: {
        operation: ["board_create", "board_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "list_name",
    displayName: "List Name",
    type: "string",
    displayOptions: {
      show: {
        operation: ["list_create", "list_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "list_archive",
    displayName: "Archive",
    type: "boolean",
    default: true,
    description: "True to archive, false to unarchive.",
    displayOptions: {
      show: {
        operation: ["list_archive"],
      },
    },
    visibility: "both",
  },
  {
    name: "card_name",
    displayName: "Card Name",
    type: "string",
    displayOptions: {
      show: {
        operation: ["card_create", "card_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "card_desc",
    displayName: "Description",
    type: "string",
    typeOptions: { rows: 4 },
    displayOptions: {
      show: {
        operation: ["card_create", "card_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "card_due",
    displayName: "Due Date",
    type: "string",
    placeholder: "2026-03-15T23:59:59.000Z",
    description: "ISO 8601 due date.",
    displayOptions: {
      show: {
        operation: ["card_create", "card_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "card_pos",
    displayName: "Position",
    type: "options",
    default: "bottom",
    options: [
      { name: "Top", value: "top" },
      { name: "Bottom", value: "bottom" },
    ],
    displayOptions: {
      show: {
        operation: ["card_create"],
      },
    },
    visibility: "both",
  },
  {
    name: "card_label_ids",
    displayName: "Label IDs",
    type: "string",
    placeholder: "label1,label2",
    description: "Comma-separated label IDs.",
    displayOptions: {
      show: {
        operation: ["card_create", "card_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "comment_id",
    displayName: "Comment ID",
    type: "string",
    required: true,
    description: "ID of the Trello action for the comment.",
    displayOptions: {
      show: {
        operation: ["comment_delete", "comment_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "comment_text",
    displayName: "Comment Text",
    type: "string",
    required: true,
    typeOptions: { rows: 3 },
    displayOptions: {
      show: {
        operation: ["comment_create", "comment_update"],
      },
    },
    visibility: "both",
  },
  {
    name: "label_id",
    displayName: "Label ID",
    type: "string",
    required: true,
    displayOptions: {
      show: {
        operation: ["label_add", "label_remove", "label_delete"],
      },
    },
    visibility: "both",
  },
  {
    name: "label_name",
    displayName: "Label Name",
    type: "string",
    displayOptions: {
      show: {
        operation: ["label_create"],
      },
    },
    visibility: "both",
  },
  {
    name: "label_color",
    displayName: "Color",
    type: "options",
    default: "blue",
    options: [
      { name: "Blue", value: "blue" },
      { name: "Green", value: "green" },
      { name: "Orange", value: "orange" },
      { name: "Red", value: "red" },
      { name: "Purple", value: "purple" },
      { name: "Pink", value: "pink" },
      { name: "Yellow", value: "yellow" },
      { name: "Sky", value: "sky" },
      { name: "Lime", value: "lime" },
      { name: "Black", value: "black" },
    ],
    displayOptions: {
      show: {
        operation: ["label_create"],
      },
    },
    visibility: "both",
  },
  {
    name: "checklist_name",
    displayName: "Checklist / Item Name",
    type: "string",
    displayOptions: {
      show: {
        operation: ["checklist_create", "checklist_add_item"],
      },
    },
    visibility: "both",
  },
  {
    name: "checklist_id",
    displayName: "Checklist ID",
    type: "string",
    required: true,
    displayOptions: {
      show: {
        operation: ["checklist_add_item", "checklist_delete"],
      },
    },
    visibility: "both",
  },
  {
    name: "check_item_id",
    displayName: "Check Item ID",
    type: "string",
    required: true,
    displayOptions: {
      show: {
        operation: ["checklist_complete_item"],
      },
    },
    visibility: "both",
  },
  {
    name: "check_item_state",
    displayName: "State",
    type: "options",
    default: "complete",
    options: [
      { name: "Complete", value: "complete" },
      { name: "Incomplete", value: "incomplete" },
    ],
    displayOptions: {
      show: {
        operation: ["checklist_complete_item"],
      },
    },
    visibility: "both",
  },
  {
    name: "attachment_url",
    displayName: "Attachment URL",
    type: "string",
    required: true,
    description: "URL of the file or link to attach.",
    displayOptions: {
      show: {
        operation: ["attachment_add"],
      },
    },
    visibility: "both",
  },
  {
    name: "attachment_id",
    displayName: "Attachment ID",
    type: "string",
    required: true,
    displayOptions: {
      show: {
        operation: ["attachment_delete"],
      },
    },
    visibility: "both",
  },
  {
    name: "member_id",
    displayName: "Member ID",
    type: "string",
    required: true,
    description: "Trello member username or member ID.",
    displayOptions: {
      show: {
        operation: ["member_add", "member_remove"],
      },
    },
    visibility: "both",
  },
  {
    name: "member_type",
    displayName: "Type",
    type: "options",
    default: "normal",
    options: [
      { name: "Normal", value: "normal" },
      { name: "Admin", value: "admin" },
      { name: "Observer", value: "observer" },
    ],
    displayOptions: {
      show: {
        operation: ["member_add"],
      },
    },
    visibility: "both",
  },
  {
    name: "limit",
    displayName: "Limit",
    type: "number",
    default: 50,
    displayOptions: {
      show: {
        operation: ["board_list", "list_get_cards", "label_list", "member_list"],
      },
    },
    visibility: "both",
  },
];

export const TrelloNode = defineNode({
  type: "trello",
  displayName: "Trello",
  description: "Create, update, and manage Trello boards, lists, cards, labels, checklists, comments, and attachments.",
  icon: "https://static.dypai.es/icons/trello.jpeg",
  logo_url: "https://static.dypai.es/icons/trello.jpeg",
  color: "#0079BF",
  version: "0.0.1",
  category: "Project Management",
  parameters,
  credentials: { type: "trello", required: true },

  validate: (params: Record<string, any>) => {
    const issues: NodeValidationIssue[] = [];
    const operation = String(params.operation || "");

    if (operation === "board_create") {
      requireParameter(issues, params, "board_name", "Board Name");
    }
    if (operation === "board_update") {
      requireAtLeastOneField(issues, params, operation, ["board_name", "board_description"]);
    }
    if (operation === "list_create") {
      requireParameter(issues, params, "list_name", "List Name");
    }
    if (operation === "list_update") {
      requireAtLeastOneField(issues, params, operation, ["list_name"]);
    }
    if (operation === "card_create") {
      requireParameter(issues, params, "card_name", "Card Name");
    }
    if (operation === "card_update") {
      requireAtLeastOneField(issues, params, operation, [
        "card_name",
        "card_desc",
        "card_due",
        "card_label_ids",
      ]);
    }
    if (operation === "label_create") {
      requireParameter(issues, params, "label_name", "Label Name");
    }
    if (operation === "checklist_create" || operation === "checklist_add_item") {
      requireParameter(issues, params, "checklist_name", "Checklist / Item Name");
    }

    return issues;
  },

  normalizeError: ({ error }) => {
    const message = error.message || "Unknown Trello error";
    const lower = message.toLowerCase();
    if (lower.includes("invalid token") || lower.includes("unauthorized")) {
      return "Trello authentication failed. Check the API key and token.";
    }
    if (lower.includes("not found")) {
      return "The Trello resource was not found. Check the ID or URL.";
    }
    return message;
  },

  run: async (ctx: NodeExecutionContext) => {
    const creds = ctx.credentials || {};
    const { operation, credential_id, limit = 50, ...params } = ctx.input;

    switch (operation) {
      case "board_create":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: "boards",
          body: {
            name: params.board_name,
            desc: params.board_description,
          },
        });

      case "board_get":
        return trelloApi({
          creds,
          method: "GET",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}`,
        });

      case "board_update":
        return trelloApi({
          creds,
          method: "PUT",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}`,
          body: {
            name: params.board_name,
            desc: params.board_description,
          },
        });

      case "board_delete":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}`,
        });

      case "board_list": {
        const data = await trelloApi({
          creds,
          method: "GET",
          endpoint: "members/me/boards",
          query: { limit },
        });
        return {
          boards: Array.isArray(data) ? data : [data],
          total: Array.isArray(data) ? data.length : 1,
        };
      }

      case "board_get_lists": {
        const data = await trelloApi({
          creds,
          method: "GET",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}/lists`,
        });
        return { lists: Array.isArray(data) ? data : [data] };
      }

      case "list_create":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: "lists",
          body: {
            idBoard: normalizeTrelloId(params.board_id, "board"),
            name: params.list_name,
          },
        });

      case "list_get":
        return trelloApi({
          creds,
          method: "GET",
          endpoint: `lists/${params.list_id}`,
        });

      case "list_get_cards": {
        const data = await trelloApi({
          creds,
          method: "GET",
          endpoint: `lists/${params.list_id}/cards`,
          query: { limit },
        });
        return { cards: Array.isArray(data) ? data : [data] };
      }

      case "list_archive":
        return trelloApi({
          creds,
          method: "PUT",
          endpoint: `lists/${params.list_id}/closed`,
          body: { value: params.list_archive !== false },
        });

      case "list_update":
        return trelloApi({
          creds,
          method: "PUT",
          endpoint: `lists/${params.list_id}`,
          body: { name: params.list_name },
        });

      case "card_create":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: "cards",
          body: {
            idList: params.list_id,
            name: params.card_name,
            desc: params.card_desc,
            due: params.card_due,
            pos: params.card_pos || "bottom",
            idLabels: normalizeDelimitedIds(params.card_label_ids),
          },
        });

      case "card_get":
        return trelloApi({
          creds,
          method: "GET",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}`,
        });

      case "card_update":
        return trelloApi({
          creds,
          method: "PUT",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}`,
          body: {
            name: params.card_name,
            desc: params.card_desc,
            due: params.card_due,
            idLabels: normalizeDelimitedIds(params.card_label_ids),
          },
        });

      case "card_delete":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}`,
        });

      case "comment_create":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/actions/comments`,
          body: { text: params.comment_text },
        });

      case "comment_delete":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/actions/${params.comment_id}/comments`,
        });

      case "comment_update":
        return trelloApi({
          creds,
          method: "PUT",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/actions/${params.comment_id}/comments`,
          body: { text: params.comment_text },
        });

      case "label_create":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: "labels",
          body: {
            idBoard: normalizeTrelloId(params.board_id, "board"),
            name: params.label_name,
            color: params.label_color || "blue",
          },
        });

      case "label_list": {
        const data = await trelloApi({
          creds,
          method: "GET",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}/labels`,
          query: { limit },
        });
        return { labels: Array.isArray(data) ? data : [data] };
      }

      case "label_add":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/idLabels`,
          body: { value: params.label_id },
        });

      case "label_remove":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/idLabels/${params.label_id}`,
        });

      case "label_delete":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `labels/${params.label_id}`,
        });

      case "checklist_create":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/checklists`,
          body: { name: params.checklist_name },
        });

      case "checklist_add_item":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: `checklists/${params.checklist_id}/checkItems`,
          body: { name: params.checklist_name },
        });

      case "checklist_complete_item":
        return trelloApi({
          creds,
          method: "PUT",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/checkItem/${params.check_item_id}`,
          body: {
            state: params.check_item_state === "complete" ? "complete" : "incomplete",
          },
        });

      case "checklist_delete":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `checklists/${params.checklist_id}`,
        });

      case "checklist_list": {
        const data = await trelloApi({
          creds,
          method: "GET",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/checklists`,
        });
        return { checklists: Array.isArray(data) ? data : [data] };
      }

      case "attachment_add":
        return trelloApi({
          creds,
          method: "POST",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/attachments`,
          body: { url: params.attachment_url },
        });

      case "attachment_list": {
        const data = await trelloApi({
          creds,
          method: "GET",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/attachments`,
        });
        return { attachments: Array.isArray(data) ? data : [data] };
      }

      case "attachment_delete":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `cards/${normalizeTrelloId(params.card_id, "card")}/attachments/${params.attachment_id}`,
        });

      case "member_list": {
        const data = await trelloApi({
          creds,
          method: "GET",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}/members`,
          query: { limit },
        });
        return { members: Array.isArray(data) ? data : [data] };
      }

      case "member_add":
        return trelloApi({
          creds,
          method: "PUT",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}/members/${params.member_id}`,
          query: {
            type: params.member_type || "normal",
          },
        });

      case "member_remove":
        return trelloApi({
          creds,
          method: "DELETE",
          endpoint: `boards/${normalizeTrelloId(params.board_id, "board")}/members/${params.member_id}`,
        });

      default:
        throw new Error(`Unknown Trello operation: ${operation}`);
    }
  },
});
