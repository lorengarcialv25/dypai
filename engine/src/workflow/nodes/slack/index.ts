import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const SlackCredentials = defineCredentials({
  name: "slack",
  display_name: "Slack Bot Token",
  description: "Slack Bot User OAuth Token for your workspace.",
  logo_url: "https://static.dypai.es/icons/slack.svg",
  schema_json: {
    properties: [
      {
        name: "botToken",
        displayName: "Bot Token",
        type: "string",
        required: true,
        description: "Slack Bot User OAuth Token (xoxb-...).",
        placeholder: "xoxb-...",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

// Slack returns HTTP 200 even on errors, signalling success via `data.ok`. The
// connector runtime handles transport (auth, retry, timeout, SSRF host guard);
// the isError hook reproduces Slack's API-level error policy + friendly messages.
const SLACK_SPEC: ConnectorSpec = {
  name: "Slack",
  baseUrl: "https://slack.com/api",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json; charset=utf-8" },
  isError: (res) => {
    if (res.body && res.body.ok === true) return null;
    const code = res.body?.error;
    const errorMap: Record<string, string> = {
      channel_not_found: "Channel not found. Check the channel ID.",
      not_in_channel: "Bot is not in this channel. Invite the bot first.",
      invalid_auth: "Invalid token. Check your Slack credentials.",
      missing_scope: `Missing scope: ${res.body?.needed || "unknown"}. Update your Slack app permissions.`,
      not_authed: "No authentication token provided.",
    };
    return `Slack API error: ${errorMap[code] || code || `HTTP ${res.status}`}`;
  },
};

async function slackApi(token: string, method: string, body?: Record<string, any>): Promise<any> {
  return callConnector(SLACK_SPEC, { method: "POST", path: `/${method}`, body }, { token });
}

// ─── Node Definition ─────────────────────────────────────────────

export const SlackNode = defineNode({
  type: "slack",
  displayName: "Slack",
  description: "Envía mensajes e interactúa con espacios de trabajo de Slack.",
  icon: "https://static.dypai.es/icons/slack.svg",
  logo_url: "https://static.dypai.es/icons/slack.svg",
  color: "#4A154B",
  version: "0.0.1",
  category: "Communication",

  parameters: [
    {
      name: "credential_id",
      displayName: "Slack Credentials",
      type: "credentialsSelect",
      credentialType: "slack",
      required: true,
      visibility: "user",
    },
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      required: true,
      default: "message",
      options: [
        { name: "Message", value: "message" },
        { name: "Channel", value: "channel" },
        { name: "User", value: "user" },
        { name: "Reaction", value: "reaction" },
      ],
      visibility: "both",
    },

    // ── Message Operations ──
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "send_message",
      options: [
        { name: "Send Message", value: "send_message", description: "Post a message to a channel." },
        { name: "Update Message", value: "update_message", description: "Update an existing message." },
        { name: "Delete Message", value: "delete_message", description: "Delete a message." },
        { name: "Get Permalink", value: "get_permalink", description: "Get permanent link to a message." },
        { name: "Search Messages", value: "search_messages", description: "Search for messages." },
        // Channel
        { name: "List Channels", value: "list_channels", description: "List workspace channels." },
        { name: "Channel Info", value: "channel_info", description: "Get channel details." },
        { name: "Channel History", value: "channel_history", description: "Get messages in a channel." },
        { name: "Invite to Channel", value: "invite_channel", description: "Invite users to a channel." },
        // User
        { name: "Get User", value: "get_user", description: "Get user info." },
        { name: "List Users", value: "list_users", description: "List workspace members." },
        // Reaction
        { name: "Add Reaction", value: "add_reaction", description: "Add emoji reaction to a message." },
        { name: "Remove Reaction", value: "remove_reaction", description: "Remove an emoji reaction." },
      ],
      visibility: "both",
    },

    // ── Channel target ──
    {
      name: "channel",
      displayName: "Channel",
      type: "string",
      required: true,
      placeholder: "C01ABCDEF or #general",
      description: "Channel ID or name.",
      displayOptions: { show: { operation: ["send_message", "update_message", "delete_message", "get_permalink", "channel_info", "channel_history", "invite_channel", "add_reaction", "remove_reaction"] } },
      visibility: "both",
    },

    // ── Message text ──
    {
      name: "text",
      displayName: "Message Text",
      type: "string",
      required: true,
      typeOptions: { rows: 4 },
      description: "Message content. Supports Slack markdown.",
      displayOptions: { show: { operation: ["send_message"] } },
      visibility: "both",
    },
    {
      name: "update_text",
      displayName: "New Text",
      type: "string",
      required: true,
      typeOptions: { rows: 4 },
      displayOptions: { show: { operation: ["update_message"] } },
      visibility: "both",
    },

    // ── Block Kit ──
    {
      name: "blocks",
      displayName: "Block Kit JSON",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description: "Slack Block Kit blocks (overrides text for display).",
      displayOptions: { show: { operation: ["send_message", "update_message"] } },
      visibility: "both",
    },

    // ── Thread ──
    {
      name: "thread_ts",
      displayName: "Thread Timestamp",
      type: "string",
      description: "Reply in thread. Use message timestamp.",
      displayOptions: { show: { operation: ["send_message"] } },
      visibility: "both",
    },
    {
      name: "reply_broadcast",
      displayName: "Also Send to Channel",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["send_message"] } },
      visibility: "both",
    },

    // ── Message timestamp (for update/delete/reaction/permalink) ──
    {
      name: "ts",
      displayName: "Message Timestamp",
      type: "string",
      required: true,
      description: "Timestamp of the message (e.g., 1234567890.123456).",
      displayOptions: { show: { operation: ["update_message", "delete_message", "get_permalink", "add_reaction", "remove_reaction"] } },
      visibility: "both",
    },

    // ── Emoji for reactions ──
    {
      name: "emoji",
      displayName: "Emoji",
      type: "string",
      required: true,
      placeholder: "thumbsup",
      description: "Emoji name without colons.",
      displayOptions: { show: { operation: ["add_reaction", "remove_reaction"] } },
      visibility: "both",
    },

    // ── Search query ──
    {
      name: "query",
      displayName: "Search Query",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["search_messages"] } },
      visibility: "both",
    },

    // ── User ID ──
    {
      name: "user_id",
      displayName: "User ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_user"] } },
      visibility: "both",
    },

    // ── Invite: users ──
    {
      name: "user_ids",
      displayName: "User IDs",
      type: "string",
      required: true,
      description: "Comma-separated user IDs to invite.",
      displayOptions: { show: { operation: ["invite_channel"] } },
      visibility: "both",
    },

    // ── Pagination ──
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["list_channels", "channel_history", "list_users", "search_messages"] } },
      visibility: "both",
    },
  ],

  credentials: { type: "slack", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, ...params } = ctx.input;
    const token = ctx.credentials?.botToken;
    if (!token) throw new Error("Slack bot token is required. Please select valid credentials.");

    switch (operation) {
      // ── Messages ──
      case "send_message": {
        const body: Record<string, any> = {
          channel: params.channel,
          text: params.text,
        };
        if (params.blocks) {
          const blocks = typeof params.blocks === "string" ? JSON.parse(params.blocks) : params.blocks;
          if (Array.isArray(blocks) && blocks.length > 0) body.blocks = blocks;
        }
        if (params.thread_ts) {
          body.thread_ts = params.thread_ts;
          if (params.reply_broadcast) body.reply_broadcast = true;
        }
        const result = await slackApi(token, "chat.postMessage", body);
        return { ts: result.ts, channel: result.channel, message: result.message };
      }

      case "update_message": {
        const body: Record<string, any> = {
          channel: params.channel,
          ts: params.ts,
          text: params.update_text,
        };
        if (params.blocks) {
          const blocks = typeof params.blocks === "string" ? JSON.parse(params.blocks) : params.blocks;
          if (Array.isArray(blocks) && blocks.length > 0) body.blocks = blocks;
        }
        const result = await slackApi(token, "chat.update", body);
        return { ts: result.ts, channel: result.channel };
      }

      case "delete_message": {
        const result = await slackApi(token, "chat.delete", {
          channel: params.channel,
          ts: params.ts,
        });
        return { ts: result.ts, channel: result.channel };
      }

      case "get_permalink": {
        const result = await slackApi(token, "chat.getPermalink", {
          channel: params.channel,
          message_ts: params.ts,
        });
        return { permalink: result.permalink, channel: params.channel };
      }

      case "search_messages": {
        // search.messages uses GET-style but Slack allows POST too
        const result = await slackApi(token, "search.messages", {
          query: params.query,
          count: Math.min(params.limit || 50, 100),
          sort: "timestamp",
          sort_dir: "desc",
        });
        return {
          messages: result.messages?.matches || [],
          total: result.messages?.total || 0,
        };
      }

      // ── Channels ──
      case "list_channels": {
        const result = await slackApi(token, "conversations.list", {
          limit: Math.min(params.limit || 50, 200),
          types: "public_channel,private_channel",
          exclude_archived: true,
        });
        return {
          channels: result.channels?.map((c: any) => ({
            id: c.id,
            name: c.name,
            topic: c.topic?.value,
            purpose: c.purpose?.value,
            num_members: c.num_members,
            is_private: c.is_private,
          })) || [],
        };
      }

      case "channel_info": {
        const result = await slackApi(token, "conversations.info", {
          channel: params.channel,
          include_num_members: true,
        });
        const c = result.channel;
        return {
          id: c.id,
          name: c.name,
          topic: c.topic?.value,
          purpose: c.purpose?.value,
          num_members: c.num_members,
          is_private: c.is_private,
          created: c.created,
        };
      }

      case "channel_history": {
        const result = await slackApi(token, "conversations.history", {
          channel: params.channel,
          limit: Math.min(params.limit || 50, 100),
        });
        return {
          messages: result.messages || [],
          has_more: result.has_more || false,
        };
      }

      case "invite_channel": {
        const userIds = params.user_ids.split(",").map((id: string) => id.trim()).join(",");
        const result = await slackApi(token, "conversations.invite", {
          channel: params.channel,
          users: userIds,
        });
        return { channel: result.channel?.id, ok: true };
      }

      // ── Users ──
      case "get_user": {
        const result = await slackApi(token, "users.info", { user: params.user_id });
        const u = result.user;
        return {
          id: u.id,
          name: u.name,
          real_name: u.real_name,
          email: u.profile?.email,
          title: u.profile?.title,
          is_admin: u.is_admin,
          is_bot: u.is_bot,
          timezone: u.tz,
        };
      }

      case "list_users": {
        const result = await slackApi(token, "users.list", {
          limit: Math.min(params.limit || 50, 200),
        });
        return {
          users: result.members?.map((u: any) => ({
            id: u.id,
            name: u.name,
            real_name: u.real_name,
            email: u.profile?.email,
            is_admin: u.is_admin,
            is_bot: u.is_bot,
          })) || [],
        };
      }

      // ── Reactions ──
      case "add_reaction": {
        await slackApi(token, "reactions.add", {
          channel: params.channel,
          timestamp: params.ts,
          name: params.emoji,
        });
        return { ok: true, emoji: params.emoji, channel: params.channel };
      }

      case "remove_reaction": {
        await slackApi(token, "reactions.remove", {
          channel: params.channel,
          timestamp: params.ts,
          name: params.emoji,
        });
        return { ok: true, removed: params.emoji, channel: params.channel };
      }

      default:
        throw new Error(`Unknown Slack operation: ${operation}`);
    }
  },
});
