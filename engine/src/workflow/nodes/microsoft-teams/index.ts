import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import {
  buildGraphSpec, getGraphAccessToken, graphApi,
  GRAPH_AUTH_URL, GRAPH_TOKEN_URL, GRAPH_BASE_SCOPES,
} from "../_shared/microsoft-graph";

const SCOPES = [
  ...GRAPH_BASE_SCOPES,
  "Team.ReadBasic.All",
  "Channel.ReadBasic.All",
  "ChannelMessage.Send",
  "ChannelMessage.Read.All",
  "Chat.ReadWrite",
];

export const MicrosoftTeamsCredentials = defineCredentials({
  name: "microsoft_teams",
  display_name: "Microsoft Teams",
  description: "Connect a Microsoft 365 account to post and read Teams messages.",
  icon: "lucide:message-square",
  logo_url: "https://static.dypai.es/icons/microsoft-teams.png?v=20260812",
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

const TEAMS_SPEC = buildGraphSpec("Microsoft Teams");

/** Graph message body: HTML unless plain text was requested. */
function messageBody(content: any, html: any) {
  return { body: { contentType: html === false ? "text" : "html", content: content ?? "" } };
}

export const MicrosoftTeamsNode = defineNode({
  type: "microsoft_teams",
  displayName: "Microsoft Teams",
  description: "Post and read messages in Teams channels and chats.",
  icon: "https://static.dypai.es/icons/microsoft-teams.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/microsoft-teams.png?v=20260812",
  color: "#6264A7",
  version: "1.0.0",
  category: "Communication",
  callableByAgent: true,

  credentials: { type: "microsoft_teams", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Channel Message", value: "channel_message" },
        { name: "Chat Message", value: "chat_message" },
        { name: "Channel", value: "channel" },
        { name: "Team", value: "team" },
      ],
      default: "channel_message",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Send", value: "channel_message_send" },
        { name: "Reply", value: "channel_message_reply" },
        { name: "Get Many", value: "channel_message_get_many" },
      ],
      default: "channel_message_send",
      required: true,
      displayOptions: { show: { resource: ["channel_message"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Send", value: "chat_message_send" },
        { name: "Get Many", value: "chat_message_get_many" },
        { name: "List Chats", value: "chat_get_many" },
      ],
      default: "chat_message_send",
      required: true,
      displayOptions: { show: { resource: ["chat_message"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Many", value: "channel_get_many" },
        { name: "Create", value: "channel_create" },
        { name: "Delete", value: "channel_delete" },
      ],
      default: "channel_get_many",
      required: true,
      displayOptions: { show: { resource: ["channel"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [{ name: "Get Many", value: "team_get_many" }],
      default: "team_get_many",
      required: true,
      displayOptions: { show: { resource: ["team"] } },
    },

    {
      name: "team_id",
      displayName: "Team ID",
      type: "string",
      required: true,
      description: "Find it with resource=Team, operation=Get Many.",
      displayOptions: {
        show: {
          operation: [
            "channel_message_send", "channel_message_reply", "channel_message_get_many",
            "channel_get_many", "channel_create", "channel_delete",
          ],
        },
      },
    },
    {
      name: "channel_id",
      displayName: "Channel ID",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: ["channel_message_send", "channel_message_reply", "channel_message_get_many", "channel_delete"],
        },
      },
    },
    {
      name: "chat_id",
      displayName: "Chat ID",
      type: "string",
      required: true,
      description: "Find it with operation=List Chats.",
      displayOptions: { show: { operation: ["chat_message_send", "chat_message_get_many"] } },
    },
    {
      name: "message_id",
      displayName: "Message ID",
      type: "string",
      required: true,
      description: "The root message being replied to.",
      displayOptions: { show: { operation: ["channel_message_reply"] } },
    },
    {
      name: "content",
      displayName: "Message",
      type: "string",
      required: true,
      typeOptions: { rows: 4 },
      displayOptions: {
        show: { operation: ["channel_message_send", "channel_message_reply", "chat_message_send"] },
      },
    },
    {
      name: "html",
      displayName: "Send as HTML",
      type: "boolean",
      default: true,
      displayOptions: {
        show: { operation: ["channel_message_send", "channel_message_reply", "chat_message_send"] },
      },
    },
    {
      name: "channel_name",
      displayName: "Channel Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["channel_create"] } },
    },
    {
      name: "channel_description",
      displayName: "Description",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["channel_create"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 25,
      displayOptions: {
        show: {
          operation: [
            "channel_message_get_many", "chat_message_get_many",
            "chat_get_many", "channel_get_many", "team_get_many",
          ],
        },
      },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = getGraphAccessToken(ctx.credentials);

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      graphApi(TEAMS_SPEC, token, method, path, body, query);

    const list = async (key: string, path: string, query?: Record<string, any>) => {
      const res = await api("GET", path, undefined, { $top: limit ?? 25, ...query });
      const items = Array.isArray(res.value) ? res.value : [];
      return { [key]: items, total: items.length };
    };

    const team = () => encodeURIComponent(i.team_id);
    const channel = () => encodeURIComponent(i.channel_id);

    switch (operation) {
      case "team_get_many":
        return list("teams", "/me/joinedTeams");

      case "channel_get_many":
        return list("channels", `/teams/${team()}/channels`);

      case "channel_create":
        return api("POST", `/teams/${team()}/channels`, {
          displayName: i.channel_name,
          ...(i.channel_description ? { description: i.channel_description } : {}),
        });

      case "channel_delete":
        await api("DELETE", `/teams/${team()}/channels/${channel()}`);
        return { ok: true, id: i.channel_id };

      case "channel_message_send":
        return api("POST", `/teams/${team()}/channels/${channel()}/messages`, messageBody(i.content, i.html));

      case "channel_message_reply":
        return api(
          "POST",
          `/teams/${team()}/channels/${channel()}/messages/${encodeURIComponent(i.message_id)}/replies`,
          messageBody(i.content, i.html),
        );

      case "channel_message_get_many":
        return list("messages", `/teams/${team()}/channels/${channel()}/messages`);

      case "chat_get_many":
        return list("chats", "/me/chats");

      case "chat_message_send":
        return api("POST", `/chats/${encodeURIComponent(i.chat_id)}/messages`, messageBody(i.content, i.html));

      case "chat_message_get_many":
        return list("messages", `/chats/${encodeURIComponent(i.chat_id)}/messages`);

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("InvalidAuthenticationToken") || msg.includes("(401)")) {
      return "Microsoft rejected the token. Reconnect your Microsoft account.";
    }
    if (msg.includes("(403)")) {
      return "Missing permissions. Channel messages need ChannelMessage.Send and admin consent on most tenants.";
    }
    if (msg.includes("(404)")) return "Team, channel or chat not found. Check the IDs.";
    if (msg.includes("(429)")) return "Microsoft Graph throttled the request. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    has_team_id: Boolean(input.team_id),
  }),
});
