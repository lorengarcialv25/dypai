import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import {
  buildGraphSpec, getGraphAccessToken, graphApi, graphPrincipalPath,
  GRAPH_AUTH_URL, GRAPH_TOKEN_URL, GRAPH_BASE_SCOPES,
} from "../_shared/microsoft-graph";

const SCOPES = [...GRAPH_BASE_SCOPES, "Files.ReadWrite", "Files.ReadWrite.All"];

export const MicrosoftOneDriveCredentials = defineCredentials({
  name: "microsoft_onedrive",
  display_name: "Microsoft OneDrive",
  description: "Connect a Microsoft 365 account to manage files and folders on OneDrive.",
  icon: "lucide:hard-drive",
  logo_url: "https://static.dypai.es/icons/microsoft-onedrive.png?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    client_mode: "platform",
    auth_url: GRAPH_AUTH_URL,
    token_url: GRAPH_TOKEN_URL,
    scopes: SCOPES,
    auth_query_params: { response_mode: "query", prompt: "consent" },
  },
  schema_json: {
    properties: [
      {
        name: "userPrincipalName",
        displayName: "Drive Owner",
        type: "string",
        required: false,
        description: "Optional. Act on another user's OneDrive instead of the signed-in user's.",
        placeholder: "usuario@empresa.com",
      },
    ],
  },
});

const ONEDRIVE_SPEC = buildGraphSpec("Microsoft OneDrive");

/** Graph path segment for an item: an ID, or "root" when none is given. */
function itemRef(id: string | undefined): string {
  return id && String(id).trim() ? `items/${encodeURIComponent(id)}` : "root";
}

export const MicrosoftOneDriveNode = defineNode({
  type: "microsoft_onedrive",
  displayName: "Microsoft OneDrive",
  description: "Upload, download, search and organise files and folders on OneDrive.",
  icon: "https://static.dypai.es/icons/microsoft-onedrive.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/microsoft-onedrive.png?v=20260812",
  color: "#0078D4",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "microsoft_onedrive", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "File", value: "file" },
        { name: "Folder", value: "folder" },
      ],
      default: "file",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Upload", value: "file_upload" },
        { name: "Get", value: "file_get" },
        { name: "Get Download URL", value: "file_download_url" },
        { name: "Search", value: "file_search" },
        { name: "Copy", value: "file_copy" },
        { name: "Rename/Move", value: "file_move" },
        { name: "Share", value: "file_share" },
        { name: "Delete", value: "file_delete" },
      ],
      default: "file_upload",
      required: true,
      displayOptions: { show: { resource: ["file"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "folder_create" },
        { name: "List Children", value: "folder_children" },
        { name: "Share", value: "folder_share" },
        { name: "Delete", value: "folder_delete" },
      ],
      default: "folder_children",
      required: true,
      displayOptions: { show: { resource: ["folder"] } },
    },

    {
      name: "item_id",
      displayName: "Item ID",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: [
            "file_get", "file_download_url", "file_copy", "file_move",
            "file_share", "file_delete", "folder_share", "folder_delete",
          ],
        },
      },
    },
    {
      name: "parent_id",
      displayName: "Parent Folder ID",
      type: "string",
      required: false,
      description: "Empty targets the drive root.",
      displayOptions: { show: { operation: ["file_upload", "folder_create", "folder_children", "file_copy"] } },
    },
    {
      name: "filename",
      displayName: "File Name",
      type: "string",
      required: true,
      placeholder: "informe.txt",
      displayOptions: { show: { operation: ["file_upload"] } },
    },
    {
      name: "content",
      displayName: "Content",
      type: "string",
      required: true,
      typeOptions: { rows: 6 },
      description: "Text content of the file. For binary assets use the DYPAI Storage node instead.",
      displayOptions: { show: { operation: ["file_upload"] } },
    },
    {
      name: "folder_name",
      displayName: "Folder Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["folder_create"] } },
    },
    {
      name: "new_name",
      displayName: "New Name",
      type: "string",
      required: false,
      description: "Rename the item. Leave empty to only move it.",
      displayOptions: { show: { operation: ["file_move", "file_copy"] } },
    },
    {
      name: "destination_id",
      displayName: "Destination Folder ID",
      type: "string",
      required: false,
      description: "Move the item into this folder. Leave empty to only rename it.",
      displayOptions: { show: { operation: ["file_move"] } },
    },
    {
      name: "query",
      displayName: "Search",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["file_search"] } },
    },
    {
      name: "share_type",
      displayName: "Link Type",
      type: "options",
      options: [
        { name: "View", value: "view" },
        { name: "Edit", value: "edit" },
      ],
      default: "view",
      displayOptions: { show: { operation: ["file_share", "folder_share"] } },
    },
    {
      name: "share_scope",
      displayName: "Scope",
      type: "options",
      options: [
        { name: "Anyone with the link", value: "anonymous" },
        { name: "People in my organisation", value: "organization" },
      ],
      default: "organization",
      displayOptions: { show: { operation: ["file_share", "folder_share"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["folder_children", "file_search"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = getGraphAccessToken(ctx.credentials);
    const base = `${graphPrincipalPath(ctx.credentials)}/drive`;

    const api = (method: string, path: string, body?: any, query?: Record<string, any>, headers?: Record<string, string>) =>
      graphApi(ONEDRIVE_SPEC, token, method, `${base}${path}`, body, query, headers);

    switch (operation) {
      case "file_upload":
        // The :/content: form creates or replaces a file by path in one call.
        // Fine for text; large binaries need an upload session, which the
        // DYPAI Storage node covers.
        return api(
          "PUT",
          `/${itemRef(i.parent_id)}:/${encodeURIComponent(i.filename)}:/content`,
          i.content,
          undefined,
          { "Content-Type": "text/plain" },
        );

      case "file_get":
        return api("GET", `/items/${encodeURIComponent(i.item_id)}`);

      case "file_download_url": {
        // Returning Graph's short-lived direct URL keeps large files out of the
        // workflow payload; downstream nodes can fetch it directly.
        const item = await api("GET", `/items/${encodeURIComponent(i.item_id)}`, undefined, {
          $select: "id,name,size,@microsoft.graph.downloadUrl",
        });
        return {
          id: item.id,
          name: item.name,
          size: item.size,
          download_url: item["@microsoft.graph.downloadUrl"],
        };
      }

      case "file_search": {
        const res = await api("GET", `/root/search(q='${String(i.query).replace(/'/g, "''")}')`, undefined, {
          $top: limit ?? 50,
        });
        const items = Array.isArray(res.value) ? res.value : [];
        return { items, total: items.length };
      }

      case "file_copy": {
        const body: any = {};
        if (i.parent_id) body.parentReference = { id: i.parent_id };
        if (i.new_name) body.name = i.new_name;
        await api("POST", `/items/${encodeURIComponent(i.item_id)}/copy`, body);
        // Copy is asynchronous: Graph answers 202 with a monitor URL, no item.
        return { ok: true, id: i.item_id, status: "copy_started" };
      }

      case "file_move": {
        const body: any = {};
        if (i.destination_id) body.parentReference = { id: i.destination_id };
        if (i.new_name) body.name = i.new_name;
        if (Object.keys(body).length === 0) {
          throw new Error("Provide 'new_name', 'destination_id', or both.");
        }
        return api("PATCH", `/items/${encodeURIComponent(i.item_id)}`, body);
      }

      case "file_share":
      case "folder_share": {
        const link = await api("POST", `/items/${encodeURIComponent(i.item_id)}/createLink`, {
          type: i.share_type || "view",
          scope: i.share_scope || "organization",
        });
        return { id: i.item_id, url: link?.link?.webUrl, type: link?.link?.type, scope: link?.link?.scope };
      }

      case "file_delete":
      case "folder_delete":
        await api("DELETE", `/items/${encodeURIComponent(i.item_id)}`);
        return { ok: true, id: i.item_id };

      case "folder_create":
        return api("POST", `/${itemRef(i.parent_id)}/children`, {
          name: i.folder_name,
          folder: {},
          // Graph requires this hint; without it a name clash 409s.
          "@microsoft.graph.conflictBehavior": "rename",
        });

      case "folder_children": {
        const res = await api("GET", `/${itemRef(i.parent_id)}/children`, undefined, { $top: limit ?? 50 });
        const items = Array.isArray(res.value) ? res.value : [];
        return { items, total: items.length };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];
    if (params.operation === "file_move" && !params.new_name && !params.destination_id) {
      issues.push({
        error: "parameter_missing",
        detail: "file_move needs 'new_name' (rename), 'destination_id' (move), or both.",
      });
    }
    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("InvalidAuthenticationToken") || msg.includes("(401)")) {
      return "Microsoft rejected the token. Reconnect your Microsoft account.";
    }
    if (msg.includes("(403)")) return "Missing permissions. Check that the Files.ReadWrite scope is granted.";
    if (msg.includes("itemNotFound") || msg.includes("(404)")) return "File or folder not found. Check the item ID.";
    if (msg.includes("nameAlreadyExists") || msg.includes("(409)")) return "An item with that name already exists in the destination.";
    if (msg.includes("(429)")) return "Microsoft Graph throttled the request. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    has_item_id: Boolean(input.item_id),
  }),
});
