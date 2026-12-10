import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getGoogleAccessToken, googleApiErrorMessage } from "../_shared/google-auth";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

const SCOPES = [
  "https://www.googleapis.com/auth/chat.messages",
  "https://www.googleapis.com/auth/chat.spaces.readonly",
];

export const GoogleChatCredentials = defineCredentials({
  name: "google_chat",
  display_name: "Google Chat",
  description: "Connect a Google Workspace account to post and read Google Chat messages.",
  icon: "lucide:message-circle",
  logo_url: "https://static.dypai.es/icons/google-chat.png?v=20260812",
  auth_method: "both",
  oauth2_config: {
    client_mode: "platform",
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    scopes: SCOPES,
    auth_query_params: { access_type: "offline", prompt: "consent" },
  },
  schema_json: {
    properties: [
      { name: "auth_type", displayName: "Auth Type", type: "string", required: true, description: "oauth2 or service_account" },
      { name: "service_account_json", displayName: "Service Account JSON", type: "string", required: false, description: "Full service account JSON. Only for auth_type=service_account." },
    ],
  },
});

const CHAT_SPEC: ConnectorSpec = {
  name: "Google Chat",
  baseUrl: "https://chat.googleapis.com/v1",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => (res.ok ? null : googleApiErrorMessage("Google Chat", res.status, res.body)),
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

/**
 * Chat resource names are already fully qualified ("spaces/AAA", "spaces/AAA/messages/BBB").
 * Accepts a bare ID too and prefixes it.
 */
export function spaceName(value: string): string {
  const v = String(value || "").trim();
  if (!v) throw new Error("A space is required (e.g. spaces/AAAA or the bare ID).");
  return v.startsWith("spaces/") ? v : `spaces/${v}`;
}

export const GoogleChatNode = defineNode({
  type: "google_chat",
  displayName: "Google Chat",
  description: "Send and read messages in Google Chat spaces.",
  icon: "https://static.dypai.es/icons/google-chat.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-chat.png?v=20260812",
  color: "#00AC47",
  version: "1.0.0",
  category: "Communication",
  callableByAgent: true,

  credentials: { type: "google_chat", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Send Message", value: "message_send" },
        { name: "Reply in Thread", value: "message_reply" },
        { name: "Get Message", value: "message_get" },
        { name: "Update Message", value: "message_update" },
        { name: "Delete Message", value: "message_delete" },
        { name: "List Spaces", value: "space_get_many" },
        { name: "Get Space", value: "space_get" },
        { name: "List Members", value: "member_get_many" },
      ],
      default: "message_send",
      required: true,
    },
    {
      name: "space",
      displayName: "Space",
      type: "string",
      required: true,
      placeholder: "spaces/AAAAAAAAAAA",
      description: "Space resource name or bare ID. List them with operation=List Spaces.",
      displayOptions: {
        show: { operation: ["message_send", "message_reply", "space_get", "member_get_many"] },
      },
    },
    {
      name: "message_name",
      displayName: "Message",
      type: "string",
      required: true,
      placeholder: "spaces/AAA/messages/BBB",
      description: "Full message resource name, as returned by Send Message.",
      displayOptions: { show: { operation: ["message_get", "message_update", "message_delete"] } },
    },
    {
      name: "text",
      displayName: "Text",
      type: "string",
      required: true,
      typeOptions: { rows: 4 },
      displayOptions: { show: { operation: ["message_send", "message_reply", "message_update"] } },
    },
    {
      name: "thread_key",
      displayName: "Thread Key",
      type: "string",
      required: true,
      description: "Thread to reply into. Use the `thread.name` from an earlier message.",
      displayOptions: { show: { operation: ["message_reply"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["space_get_many", "member_get_many"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = await getGoogleAccessToken(ctx.credentials, SCOPES);

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(CHAT_SPEC, { method, path, body, query }, { token });

    switch (operation) {
      case "message_send":
        return api("POST", `/${spaceName(i.space)}/messages`, { text: i.text });

      case "message_reply":
        // messageReplyOption makes Chat thread the message instead of starting
        // a new conversation when the thread already exists.
        return api(
          "POST",
          `/${spaceName(i.space)}/messages`,
          { text: i.text, thread: { name: i.thread_key } },
          { messageReplyOption: "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD" },
        );

      case "message_get":
        return api("GET", `/${i.message_name}`);

      case "message_update":
        return api("PATCH", `/${i.message_name}`, { text: i.text }, { updateMask: "text" });

      case "message_delete":
        await api("DELETE", `/${i.message_name}`);
        return { ok: true, name: i.message_name };

      case "space_get_many": {
        const res = await api("GET", "/spaces", undefined, { pageSize: limit ?? 50 });
        const items = Array.isArray(res.spaces) ? res.spaces : [];
        return { spaces: items, total: items.length, next_page_token: res.nextPageToken };
      }

      case "space_get":
        return api("GET", `/${spaceName(i.space)}`);

      case "member_get_many": {
        const res = await api("GET", `/${spaceName(i.space)}/members`, undefined, { pageSize: limit ?? 50 });
        const items = Array.isArray(res.memberships) ? res.memberships : [];
        return { members: items, total: items.length };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Google Chat rejected the token. Reconnect your Google account.";
    if (msg.includes("403")) return "Missing permissions. The Chat API must be enabled and the app added to the space.";
    if (msg.includes("404")) return "Space or message not found. Check the resource name.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({ operation: input.operation, space: input.space }),
});
