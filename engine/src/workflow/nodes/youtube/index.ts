import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getGoogleAccessToken, googleApiErrorMessage } from "../_shared/google-auth";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

const SCOPES = [
  "https://www.googleapis.com/auth/youtube",
  "https://www.googleapis.com/auth/youtube.force-ssl",
];

export const YouTubeCredentials = defineCredentials({
  name: "youtube",
  display_name: "YouTube",
  description: "Connect a Google account to manage YouTube videos and playlists.",
  icon: "lucide:youtube",
  logo_url: "https://static.dypai.es/icons/youtube.png?v=20260812",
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

const YT_SPEC: ConnectorSpec = {
  name: "YouTube",
  baseUrl: "https://www.googleapis.com/youtube/v3",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => (res.ok ? null : googleApiErrorMessage("YouTube", res.status, res.body)),
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

/**
 * Accepts a watch URL, a youtu.be/shorts/embed link, or a bare video ID.
 *
 * A URL that matches none of the known shapes throws rather than being passed
 * through as an ID — sending a URL where YouTube expects an ID fails with an
 * opaque 404 that is hard to trace back to the parameter.
 */
export function extractVideoId(value: string): string {
  const v = String(value || "").trim();
  if (!v) throw new Error("A video ID or URL is required.");

  for (const re of [
    /[?&]v=([a-zA-Z0-9_-]+)/,
    /youtu\.be\/([a-zA-Z0-9_-]+)/,
    /\/embed\/([a-zA-Z0-9_-]+)/,
    /\/shorts\/([a-zA-Z0-9_-]+)/,
  ]) {
    const m = v.match(re);
    if (m) return m[1];
  }

  if (/^https?:\/\//i.test(v)) {
    throw new Error(`Could not read a video ID from the URL: ${v}`);
  }
  return v;
}

export const YouTubeNode = defineNode({
  type: "youtube",
  displayName: "YouTube",
  description: "Search, read and manage YouTube videos, playlists and channels.",
  icon: "https://static.dypai.es/icons/youtube.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/youtube.png?v=20260812",
  color: "#FF0000",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "youtube", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Video", value: "video" },
        { name: "Playlist", value: "playlist" },
        { name: "Channel", value: "channel" },
      ],
      default: "video",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Search", value: "video_search" },
        { name: "Get", value: "video_get" },
        { name: "Update", value: "video_update" },
        { name: "Rate", value: "video_rate" },
        { name: "Delete", value: "video_delete" },
      ],
      default: "video_search",
      required: true,
      displayOptions: { show: { resource: ["video"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Many", value: "playlist_get_many" },
        { name: "Create", value: "playlist_create" },
        { name: "List Items", value: "playlist_items" },
        { name: "Add Video", value: "playlist_add_video" },
        { name: "Delete", value: "playlist_delete" },
      ],
      default: "playlist_get_many",
      required: true,
      displayOptions: { show: { resource: ["playlist"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Mine", value: "channel_get_mine" },
        { name: "Get", value: "channel_get" },
      ],
      default: "channel_get_mine",
      required: true,
      displayOptions: { show: { resource: ["channel"] } },
    },

    {
      name: "video_id",
      displayName: "Video",
      type: "string",
      required: true,
      description: "Video ID or a full YouTube URL.",
      displayOptions: {
        show: { operation: ["video_get", "video_update", "video_rate", "video_delete", "playlist_add_video"] },
      },
    },
    {
      name: "playlist_id",
      displayName: "Playlist ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["playlist_items", "playlist_add_video", "playlist_delete"] } },
    },
    {
      name: "channel_id",
      displayName: "Channel ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["channel_get"] } },
    },
    {
      name: "query",
      displayName: "Search",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["video_search"] } },
    },
    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["playlist_create"] } },
    },
    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["video_update"] } },
    },
    {
      name: "description",
      displayName: "Description",
      type: "string",
      required: false,
      typeOptions: { rows: 4 },
      displayOptions: { show: { operation: ["video_update", "playlist_create"] } },
    },
    {
      name: "category_id",
      displayName: "Category ID",
      type: "string",
      required: true,
      default: "22",
      description: "YouTube requires the category on every video update. 22 is People & Blogs.",
      displayOptions: { show: { operation: ["video_update"] } },
    },
    {
      name: "privacy",
      displayName: "Privacy",
      type: "options",
      options: [
        { name: "Public", value: "public" },
        { name: "Unlisted", value: "unlisted" },
        { name: "Private", value: "private" },
      ],
      default: "private",
      displayOptions: { show: { operation: ["playlist_create"] } },
    },
    {
      name: "rating",
      displayName: "Rating",
      type: "options",
      options: [
        { name: "Like", value: "like" },
        { name: "Dislike", value: "dislike" },
        { name: "Remove Rating", value: "none" },
      ],
      default: "like",
      required: true,
      displayOptions: { show: { operation: ["video_rate"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 25,
      description: "YouTube caps this at 50 per page.",
      displayOptions: { show: { operation: ["video_search", "playlist_get_many", "playlist_items"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const token = await getGoogleAccessToken(ctx.credentials, SCOPES);
    // The API rejects maxResults above 50 outright.
    const limit = Math.min(Number(i.limit ?? 25) || 25, 50);

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(YT_SPEC, { method, path, body, query }, { token });

    switch (operation) {
      case "video_search": {
        const res = await api("GET", "/search", undefined, {
          part: "snippet",
          q: i.query,
          type: "video",
          maxResults: limit,
        });
        const items = Array.isArray(res.items) ? res.items : [];
        return { videos: items, total: items.length, next_page_token: res.nextPageToken };
      }

      case "video_get": {
        const res = await api("GET", "/videos", undefined, {
          part: "snippet,contentDetails,statistics,status",
          id: extractVideoId(i.video_id),
        });
        const item = res.items?.[0];
        if (!item) throw new Error("Video not found, or it is private.");
        return item;
      }

      case "video_update": {
        const id = extractVideoId(i.video_id);
        // YouTube's update is a full replace of the `snippet` part: fields not
        // sent are cleared, so the current values are read first and merged.
        const current = await api("GET", "/videos", undefined, { part: "snippet", id });
        const snippet = current.items?.[0]?.snippet;
        if (!snippet) throw new Error("Video not found, or it is private.");

        return api("PUT", "/videos", {
          id,
          snippet: {
            ...snippet,
            title: i.title ?? snippet.title,
            description: i.description ?? snippet.description,
            categoryId: i.category_id ?? snippet.categoryId,
          },
        }, { part: "snippet" });
      }

      case "video_rate":
        await api("POST", "/videos/rate", undefined, {
          id: extractVideoId(i.video_id),
          rating: i.rating,
        });
        return { ok: true, id: extractVideoId(i.video_id), rating: i.rating };

      case "video_delete":
        await api("DELETE", "/videos", undefined, { id: extractVideoId(i.video_id) });
        return { ok: true, id: extractVideoId(i.video_id) };

      case "playlist_get_many": {
        const res = await api("GET", "/playlists", undefined, {
          part: "snippet,contentDetails",
          mine: true,
          maxResults: limit,
        });
        const items = Array.isArray(res.items) ? res.items : [];
        return { playlists: items, total: items.length };
      }

      case "playlist_create":
        return api("POST", "/playlists", {
          snippet: { title: i.title, description: i.description ?? "" },
          status: { privacyStatus: i.privacy || "private" },
        }, { part: "snippet,status" });

      case "playlist_items": {
        const res = await api("GET", "/playlistItems", undefined, {
          part: "snippet,contentDetails",
          playlistId: i.playlist_id,
          maxResults: limit,
        });
        const items = Array.isArray(res.items) ? res.items : [];
        return { items, total: items.length, next_page_token: res.nextPageToken };
      }

      case "playlist_add_video":
        return api("POST", "/playlistItems", {
          snippet: {
            playlistId: i.playlist_id,
            resourceId: { kind: "youtube#video", videoId: extractVideoId(i.video_id) },
          },
        }, { part: "snippet" });

      case "playlist_delete":
        await api("DELETE", "/playlists", undefined, { id: i.playlist_id });
        return { ok: true, id: i.playlist_id };

      case "channel_get_mine": {
        const res = await api("GET", "/channels", undefined, {
          part: "snippet,statistics,contentDetails",
          mine: true,
        });
        const item = res.items?.[0];
        if (!item) throw new Error("No channel is linked to this Google account.");
        return item;
      }

      case "channel_get": {
        const res = await api("GET", "/channels", undefined, {
          part: "snippet,statistics",
          id: i.channel_id,
        });
        const item = res.items?.[0];
        if (!item) throw new Error("Channel not found.");
        return item;
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "YouTube rejected the token. Reconnect your Google account.";
    if (msg.includes("403") && msg.includes("quota")) {
      return "YouTube API daily quota exceeded. Search costs 100 units of the 10,000 daily budget.";
    }
    if (msg.includes("403")) return "Missing permissions. The YouTube Data API must be enabled and the channel owned by this account.";
    if (msg.includes("404")) return "Video, playlist or channel not found.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    has_video_id: Boolean(input.video_id),
  }),
});
