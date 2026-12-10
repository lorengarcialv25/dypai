import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// Bot-token auth (`Authorization: Bot <token>`). The connector runtime supplies
// transport (retry, timeout, SSRF host guard); isError reproduces Discord's
// error format and mapResponse preserves the 204 -> { ok: true } behavior.
const DISCORD_SPEC: ConnectorSpec = {
  name: "Discord",
  baseUrl: "https://discord.com/api/v10",
  auth: { type: "header", field: "token", name: "Authorization", prefix: "Bot " },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    // Original parsed the raw body and used `.message` when present, else the raw text.
    const detail = (res.body && typeof res.body === "object")
      ? (res.body.message ?? JSON.stringify(res.body))
      : (res.body ?? "");
    return `Discord API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 ? { ok: true } : body),
};

async function discordApi(
  token: string,
  method: string,
  path: string,
  body?: Record<string, any>,
): Promise<any> {
  return callConnector(DISCORD_SPEC, { method, path, body }, { token });
}

// ─── Node Definition ─────────────────────────────────────────────

export const DiscordNode = defineNode({
  type: "discord",
  displayName: "Discord",
  description: "Send messages, manage channels, and interact with Discord servers.",
  icon: "https://static.dypai.es/icons/discord.svg",
  logo_url: "https://static.dypai.es/icons/discord.svg",
  color: "#5865F2",
  version: "1.0.0",
  category: "Communication",
  callableByAgent: true,

  credentials: { type: "discord", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Message", value: "message" },
        { name: "Channel", value: "channel" },
        { name: "Member", value: "member" },
        { name: "Webhook", value: "webhook" },
      ],
      default: "message",
      required: true,
    },
    // ── Message operations ────────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Send Message", value: "send_message" },
        { name: "Delete Message", value: "delete_message" },
        { name: "Get Message", value: "get_message" },
        { name: "Get Messages", value: "get_messages" },
        { name: "React", value: "react" },
      ],
      default: "send_message",
      required: true,
      displayOptions: { show: { resource: ["message"] } },
    },
    // ── Channel operations ────────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_channel" },
        { name: "Delete", value: "delete_channel" },
        { name: "Get", value: "get_channel" },
        { name: "Get Many", value: "get_channels" },
        { name: "Update", value: "update_channel" },
      ],
      default: "get_channels",
      required: true,
      displayOptions: { show: { resource: ["channel"] } },
    },
    // ── Member operations ────────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Members", value: "get_members" },
        { name: "Add Role", value: "add_role" },
        { name: "Remove Role", value: "remove_role" },
      ],
      default: "get_members",
      required: true,
      displayOptions: { show: { resource: ["member"] } },
    },
    // ── Webhook operations ───────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [{ name: "Send Message", value: "webhook_send" }],
      default: "webhook_send",
      required: true,
      displayOptions: { show: { resource: ["webhook"] } },
    },
    // ── Common params ────────────────────────────────────────
    {
      name: "guild_id",
      displayName: "Server (Guild) ID",
      type: "string",
      required: true,
      description: "Discord server ID.",
      displayOptions: { show: { resource: ["channel", "member"] } },
    },
    {
      name: "channel_id",
      displayName: "Channel ID",
      type: "string",
      required: true,
      description: "Discord channel ID.",
      displayOptions: { show: { resource: ["message"] } },
    },
    {
      name: "content",
      displayName: "Message Content",
      type: "string",
      required: true,
      description: "Message text (max 2000 chars).",
      displayOptions: { show: { operation: ["send_message", "webhook_send"] } },
    },
    {
      name: "message_id",
      displayName: "Message ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["delete_message", "get_message", "react"] } },
    },
    {
      name: "emoji",
      displayName: "Emoji",
      type: "string",
      required: true,
      description: "Emoji to react with (e.g. 👍 or custom emoji name).",
      displayOptions: { show: { operation: ["react"] } },
    },
    {
      name: "user_id",
      displayName: "User ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["add_role", "remove_role"] } },
    },
    {
      name: "role_id",
      displayName: "Role ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["add_role", "remove_role"] } },
    },
    {
      name: "webhook_url",
      displayName: "Webhook URL",
      type: "string",
      required: true,
      description: "Discord webhook URL.",
      displayOptions: { show: { resource: ["webhook"] } },
    },
    // ── Channel create params ────────────────────────────────
    {
      name: "channel_name",
      displayName: "Channel Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_channel"] } },
    },
    {
      name: "channel_type",
      displayName: "Channel Type",
      type: "options",
      options: [
        { name: "Text", value: 0 },
        { name: "Voice", value: 2 },
        { name: "Category", value: 4 },
      ],
      default: 0,
      displayOptions: { show: { operation: ["create_channel"] } },
    },
    {
      name: "topic",
      displayName: "Topic",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_channel", "update_channel"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["get_messages", "get_members"] } },
    },
    // ── Embed (optional for messages) ────────────────────────
    {
      name: "embed",
      displayName: "Embed",
      type: "json",
      required: false,
      description: 'Optional rich embed: {"title":"...","description":"...","color":5814783,"fields":[{"name":"...","value":"..."}]}',
      displayOptions: { show: { operation: ["send_message", "webhook_send"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, guild_id, channel_id, content, message_id, emoji, user_id, role_id, webhook_url, channel_name, channel_type, topic, limit, embed } = ctx.input;
    const token = ctx.credentials.botToken || ctx.credentials.token || ctx.credentials.apiKey || "";

    const embeds = embed ? [typeof embed === "string" ? JSON.parse(embed) : embed] : undefined;

    switch (operation) {
      // ── Messages ─────────────────────────────────────────
      case "send_message": {
        const body: any = { content };
        if (embeds) body.embeds = embeds;
        const result = await discordApi(token, "POST", `/channels/${channel_id}/messages`, body);
        return { message_id: result.id, channel_id: result.channel_id, content: result.content };
      }
      case "delete_message":
        await discordApi(token, "DELETE", `/channels/${channel_id}/messages/${message_id}`);
        return { deleted: true, message_id };
      case "get_message":
        return discordApi(token, "GET", `/channels/${channel_id}/messages/${message_id}`);
      case "get_messages":
        return discordApi(token, "GET", `/channels/${channel_id}/messages?limit=${limit || 50}`);
      case "react": {
        const encoded = encodeURIComponent(emoji);
        await discordApi(token, "PUT", `/channels/${channel_id}/messages/${message_id}/reactions/${encoded}/@me`);
        return { reacted: true, emoji, message_id };
      }

      // ── Channels ─────────────────────────────────────────
      case "create_channel": {
        const body: any = { name: channel_name, type: channel_type || 0 };
        if (topic) body.topic = topic;
        return discordApi(token, "POST", `/guilds/${guild_id}/channels`, body);
      }
      case "delete_channel":
        return discordApi(token, "DELETE", `/channels/${channel_id}`);
      case "get_channel":
        return discordApi(token, "GET", `/channels/${channel_id}`);
      case "get_channels":
        return discordApi(token, "GET", `/guilds/${guild_id}/channels`);
      case "update_channel": {
        const body: any = {};
        if (channel_name) body.name = channel_name;
        if (topic !== undefined) body.topic = topic;
        return discordApi(token, "PATCH", `/channels/${channel_id}`, body);
      }

      // ── Members ──────────────────────────────────────────
      case "get_members":
        return discordApi(token, "GET", `/guilds/${guild_id}/members?limit=${limit || 100}`);
      case "add_role":
        await discordApi(token, "PUT", `/guilds/${guild_id}/members/${user_id}/roles/${role_id}`);
        return { added: true, user_id, role_id };
      case "remove_role":
        await discordApi(token, "DELETE", `/guilds/${guild_id}/members/${user_id}/roles/${role_id}`);
        return { removed: true, user_id, role_id };

      // ── Webhook ──────────────────────────────────────────
      case "webhook_send": {
        const body: any = { content };
        if (embeds) body.embeds = embeds;
        const response = await fetch(webhook_url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`Discord webhook error: ${response.status}`);
        return { sent: true };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Invalid Discord bot token. Check your credentials.";
    if (msg.includes("403")) return "Bot lacks permissions for this action. Check server permissions.";
    if (msg.includes("404")) return "Resource not found. Check the ID.";
    return msg;
  },
});
