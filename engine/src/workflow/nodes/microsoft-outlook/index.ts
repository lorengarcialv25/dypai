import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import {
  buildGraphSpec,
  getGraphAccessToken,
  graphApi,
  graphPrincipalPath,
  toRecipients,
  GRAPH_AUTH_URL,
  GRAPH_TOKEN_URL,
  GRAPH_BASE_SCOPES,
} from "../_shared/microsoft-graph";

const SCOPES = [
  ...GRAPH_BASE_SCOPES,
  "Mail.ReadWrite",
  "Mail.Send",
  "MailboxSettings.Read",
];

// ─── Credentials ─────────────────────────────────────────────────

export const MicrosoftOutlookCredentials = defineCredentials({
  name: "microsoft_outlook",
  display_name: "Microsoft Outlook",
  description: "Connect a Microsoft 365 account to read and send email through Microsoft Graph.",
  icon: "lucide:mail",
  logo_url: "https://static.dypai.es/icons/microsoft-outlook.png?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    client_mode: "platform",
    auth_url: GRAPH_AUTH_URL,
    token_url: GRAPH_TOKEN_URL,
    scopes: SCOPES,
    // Microsoft only returns a refresh token when offline_access is consented
    // and the response_mode is explicit.
    auth_query_params: { response_mode: "query", prompt: "consent" },
  },
  schema_json: {
    properties: [
      {
        name: "userPrincipalName",
        displayName: "Shared Mailbox",
        type: "string",
        required: false,
        description: "Optional. Address of a shared mailbox to act on instead of the signed-in user.",
        placeholder: "soporte@empresa.com",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

const OUTLOOK_SPEC = buildGraphSpec("Microsoft Outlook");

function compact<T extends Record<string, any>>(obj: T): Partial<T> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== "") out[k] = v;
  return out as Partial<T>;
}

/** Graph message body: HTML unless the author asked for plain text. */
function messageBody(content: any, html: any) {
  if (content === undefined || content === null || content === "") return undefined;
  return { contentType: html === false ? "Text" : "HTML", content };
}

// ─── Node Definition ─────────────────────────────────────────────

export const MicrosoftOutlookNode = defineNode({
  type: "microsoft_outlook",
  displayName: "Microsoft Outlook",
  description: "Send, read and organise Outlook email through Microsoft Graph.",
  icon: "https://static.dypai.es/icons/microsoft-outlook.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/microsoft-outlook.png?v=20260812",
  color: "#0078D4",
  version: "1.0.0",
  category: "Communication",
  callableByAgent: true,

  credentials: { type: "microsoft_outlook", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Message", value: "message" },
        { name: "Draft", value: "draft" },
        { name: "Folder", value: "folder" },
      ],
      default: "message",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Send", value: "message_send" },
        { name: "Get", value: "message_get" },
        { name: "Get Many", value: "message_get_many" },
        { name: "Reply", value: "message_reply" },
        { name: "Forward", value: "message_forward" },
        { name: "Move", value: "message_move" },
        { name: "Mark Read/Unread", value: "message_mark" },
        { name: "Delete", value: "message_delete" },
      ],
      default: "message_send",
      required: true,
      displayOptions: { show: { resource: ["message"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "draft_create" },
        { name: "Get", value: "draft_get" },
        { name: "Update", value: "draft_update" },
        { name: "Send", value: "draft_send" },
        { name: "Delete", value: "draft_delete" },
      ],
      default: "draft_create",
      required: true,
      displayOptions: { show: { resource: ["draft"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "folder_create" },
        { name: "Get Many", value: "folder_get_many" },
        { name: "Delete", value: "folder_delete" },
      ],
      default: "folder_get_many",
      required: true,
      displayOptions: { show: { resource: ["folder"] } },
    },

    {
      name: "mailbox",
      displayName: "Mailbox",
      type: "string",
      required: false,
      description: "Override the mailbox for this step. Defaults to the signed-in user or the credential's shared mailbox.",
      placeholder: "soporte@empresa.com",
    },

    // ── IDs ──────────────────────────────────────────────
    {
      name: "message_id",
      displayName: "Message ID",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: [
            "message_get", "message_reply", "message_forward",
            "message_move", "message_mark", "message_delete",
          ],
        },
      },
    },
    {
      name: "draft_id",
      displayName: "Draft ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["draft_get", "draft_update", "draft_send", "draft_delete"] } },
    },
    {
      name: "folder_id",
      displayName: "Folder ID",
      type: "string",
      required: true,
      description: "Folder ID, or a well-known name such as inbox, drafts, sentitems, archive.",
      displayOptions: { show: { operation: ["message_move", "folder_delete"] } },
    },
    {
      name: "folder_id",
      displayName: "Folder",
      type: "string",
      required: false,
      description: "Restrict to one folder. ID or well-known name (inbox, sentitems, archive). Empty searches all mail.",
      displayOptions: { show: { operation: ["message_get_many"] } },
    },

    // ── Compose ──────────────────────────────────────────
    {
      name: "to",
      displayName: "To",
      type: "string",
      required: true,
      description: "Comma-separated email addresses.",
      displayOptions: { show: { operation: ["message_send", "draft_create"] } },
    },
    {
      name: "to",
      displayName: "To",
      type: "string",
      required: true,
      description: "Comma-separated email addresses.",
      displayOptions: { show: { operation: ["message_forward"] } },
    },
    {
      name: "cc",
      displayName: "CC",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["message_send", "draft_create", "draft_update"] } },
    },
    {
      name: "bcc",
      displayName: "BCC",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["message_send", "draft_create", "draft_update"] } },
    },
    {
      name: "subject",
      displayName: "Subject",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["message_send", "draft_create"] } },
    },
    {
      name: "subject",
      displayName: "Subject",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["draft_update"] } },
    },
    {
      name: "content",
      displayName: "Body",
      type: "string",
      required: true,
      typeOptions: { rows: 6 },
      displayOptions: { show: { operation: ["message_send", "draft_create"] } },
    },
    {
      name: "content",
      displayName: "Body",
      type: "string",
      required: false,
      typeOptions: { rows: 6 },
      displayOptions: { show: { operation: ["draft_update"] } },
    },
    {
      name: "comment",
      displayName: "Message",
      type: "string",
      required: false,
      typeOptions: { rows: 4 },
      description: "Text added above the quoted original.",
      displayOptions: { show: { operation: ["message_reply", "message_forward"] } },
    },
    {
      name: "reply_all",
      displayName: "Reply All",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["message_reply"] } },
    },
    {
      name: "html",
      displayName: "Send as HTML",
      type: "boolean",
      default: true,
      displayOptions: { show: { operation: ["message_send", "draft_create", "draft_update"] } },
    },
    {
      name: "save_to_sent",
      displayName: "Save to Sent Items",
      type: "boolean",
      default: true,
      displayOptions: { show: { operation: ["message_send"] } },
    },

    // ── Listing ──────────────────────────────────────────
    {
      name: "search",
      displayName: "Search",
      type: "string",
      required: false,
      description: "Free-text search across the message. Cannot be combined with Filter.",
      displayOptions: { show: { operation: ["message_get_many"] } },
    },
    {
      name: "filter",
      displayName: "Filter (OData)",
      type: "string",
      required: false,
      placeholder: "isRead eq false",
      description: "Raw OData $filter expression. Cannot be combined with Search.",
      displayOptions: { show: { operation: ["message_get_many"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 25,
      displayOptions: { show: { operation: ["message_get_many", "folder_get_many"] } },
    },

    // ── Misc ─────────────────────────────────────────────
    {
      name: "is_read",
      displayName: "Mark As",
      type: "options",
      options: [
        { name: "Read", value: "read" },
        { name: "Unread", value: "unread" },
      ],
      default: "read",
      required: true,
      displayOptions: { show: { operation: ["message_mark"] } },
    },
    {
      name: "folder_name",
      displayName: "Folder Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["folder_create"] } },
    },
    {
      name: "parent_folder_id",
      displayName: "Parent Folder",
      type: "string",
      required: false,
      description: "Create as a subfolder. Empty creates at the mailbox root.",
      displayOptions: { show: { operation: ["folder_create"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = getGraphAccessToken(ctx.credentials);
    const base = graphPrincipalPath(ctx.credentials, i.mailbox);

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      graphApi(OUTLOOK_SPEC, token, method, `${base}${path}`, body, query);

    // Shared compose payload for send / draft create / draft update.
    const composed = () =>
      compact({
        subject: i.subject,
        body: messageBody(i.content, i.html),
        toRecipients: toRecipients(i.to),
        ccRecipients: toRecipients(i.cc),
        bccRecipients: toRecipients(i.bcc),
      });

    switch (operation) {
      // ── Messages ─────────────────────────────────────────
      case "message_send": {
        await api("POST", "/sendMail", {
          message: composed(),
          saveToSentItems: i.save_to_sent !== false,
        });
        // sendMail returns 202 with no body; echo what was sent so downstream
        // nodes have something to reference.
        return { ok: true, subject: i.subject, to: i.to };
      }

      case "message_get":
        return api("GET", `/messages/${encodeURIComponent(i.message_id)}`);

      case "message_get_many": {
        const path = i.folder_id
          ? `/mailFolders/${encodeURIComponent(i.folder_id)}/messages`
          : "/messages";
        const query: Record<string, any> = { $top: limit ?? 25 };
        // Graph rejects $search together with $filter/$orderby.
        if (i.search) {
          query.$search = `"${String(i.search).replace(/"/g, '\\"')}"`;
        } else {
          if (i.filter) query.$filter = i.filter;
          query.$orderby = "receivedDateTime desc";
        }
        const res = await api("GET", path, undefined, query);
        const items = Array.isArray(res.value) ? res.value : [];
        return { messages: items, total: items.length };
      }

      case "message_reply": {
        const path = i.reply_all ? "replyAll" : "reply";
        await api("POST", `/messages/${encodeURIComponent(i.message_id)}/${path}`,
          compact({ comment: i.comment ?? "" }));
        return { ok: true, id: i.message_id, reply_all: i.reply_all === true };
      }

      case "message_forward": {
        await api("POST", `/messages/${encodeURIComponent(i.message_id)}/forward`, {
          comment: i.comment ?? "",
          toRecipients: toRecipients(i.to),
        });
        return { ok: true, id: i.message_id, to: i.to };
      }

      case "message_move":
        return api("POST", `/messages/${encodeURIComponent(i.message_id)}/move`, {
          destinationId: i.folder_id,
        });

      case "message_mark":
        return api("PATCH", `/messages/${encodeURIComponent(i.message_id)}`, {
          isRead: i.is_read !== "unread",
        });

      case "message_delete":
        await api("DELETE", `/messages/${encodeURIComponent(i.message_id)}`);
        return { ok: true, id: i.message_id };

      // ── Drafts ───────────────────────────────────────────
      case "draft_create":
        // A message POSTed to /messages is created as a draft.
        return api("POST", "/messages", composed());

      case "draft_get":
        return api("GET", `/messages/${encodeURIComponent(i.draft_id)}`);

      case "draft_update":
        return api("PATCH", `/messages/${encodeURIComponent(i.draft_id)}`, composed());

      case "draft_send":
        await api("POST", `/messages/${encodeURIComponent(i.draft_id)}/send`);
        return { ok: true, id: i.draft_id };

      case "draft_delete":
        await api("DELETE", `/messages/${encodeURIComponent(i.draft_id)}`);
        return { ok: true, id: i.draft_id };

      // ── Folders ──────────────────────────────────────────
      case "folder_create": {
        const path = i.parent_folder_id
          ? `/mailFolders/${encodeURIComponent(i.parent_folder_id)}/childFolders`
          : "/mailFolders";
        return api("POST", path, { displayName: i.folder_name });
      }

      case "folder_get_many": {
        const res = await api("GET", "/mailFolders", undefined, { $top: limit ?? 25 });
        const items = Array.isArray(res.value) ? res.value : [];
        return { folders: items, total: items.length };
      }

      case "folder_delete":
        await api("DELETE", `/mailFolders/${encodeURIComponent(i.folder_id)}`);
        return { ok: true, id: i.folder_id };

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "message_get_many" && params.search && params.filter) {
      issues.push({
        error: "invalid_parameter",
        detail: "Microsoft Graph rejects $search and $filter together. Use one or the other.",
      });
    }

    if (params.operation === "draft_update") {
      const touches = ["subject", "content", "cc", "bcc"];
      if (!touches.some((k) => params[k] !== undefined && params[k] !== "")) {
        issues.push({
          error: "parameter_missing",
          detail: "draft_update needs at least one field to change (subject, body, cc or bcc).",
        });
      }
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("InvalidAuthenticationToken") || msg.includes("(401)")) {
      return "Microsoft rejected the token. Reconnect your Microsoft account.";
    }
    if (msg.includes("ErrorAccessDenied") || msg.includes("(403)")) {
      return "Missing permissions. Check the Mail.ReadWrite and Mail.Send scopes, and access to the mailbox.";
    }
    if (msg.includes("ErrorItemNotFound") || msg.includes("(404)")) {
      return "Message or folder not found. Check the ID — Outlook IDs change when an item is moved.";
    }
    if (msg.includes("ErrorInvalidRecipients")) return "One of the recipient addresses is not valid.";
    if (msg.includes("(429)")) return "Microsoft Graph throttled the request. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    has_message_id: Boolean(input.message_id),
    uses_shared_mailbox: Boolean(input.mailbox),
  }),
});
