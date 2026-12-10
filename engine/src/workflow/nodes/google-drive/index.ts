import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getGoogleAccessToken, googleApiErrorMessage } from "../_shared/google-auth";

export const GoogleDriveCredentials = defineCredentials({
  name: "google_drive",
  display_name: "Google Drive",
  description:
    "Connect your Google Drive with your own Google Cloud OAuth Client (BYO).",
  icon: "https://static.dypai.es/icons/google-drive.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-drive.png?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    client_mode: "user",
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
    ],
    auth_query_params: {
      access_type: "offline",
      prompt: "consent",
    },
  },
  schema_json: {
    properties: [],
  },
});

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const MAX_BINARY_BYTES = 10 * 1024 * 1024;

const GOOGLE_WORKSPACE_EXPORT: Record<string, string> = {
  "application/vnd.google-apps.document":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.google-apps.spreadsheet":
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.google-apps.presentation":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

async function driveJson(
  token: string,
  path: string,
  method: string = "GET",
  body?: any
): Promise<any> {
  const response = await fetch(`${DRIVE_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as any;
  if (!response.ok) {
    throw new Error(googleApiErrorMessage("Google Drive", response.status, data));
  }
  return data;
}

function decodeBase64Content(contentBase64: string): Uint8Array {
  const cleaned = contentBase64.replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.byteLength > MAX_BINARY_BYTES) {
    throw new Error(
      `File exceeds maximum upload size of ${MAX_BINARY_BYTES} bytes (${MAX_BINARY_BYTES / (1024 * 1024)} MB).`
    );
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export const GoogleDriveNode = defineNode({
  type: "google_drive",
  displayName: "Google Drive",
  description: "List, upload, and download files from Google Drive.",
  icon: "https://static.dypai.es/icons/google-drive.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-drive.png?v=20260812",
  color: "#0F9D58",
  version: "0.0.1",
  category: "Data",

  parameters: [
    {
      name: "credential_id",
      displayName: "Google Drive Credentials",
      type: "credentialsSelect",
      credentialType: "google_drive",
      required: true,
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "list_files",
      options: [
        { name: "List Files", value: "list_files" },
        { name: "Upload File", value: "upload_file" },
        { name: "Download File", value: "download_file" },
      ],
      visibility: "both",
    },
    {
      name: "query",
      displayName: "Search Query",
      type: "string",
      description: "Drive query language, e.g. name contains 'invoice' and trashed = false",
      displayOptions: { show: { operation: ["list_files"] } },
      visibility: "both",
    },
    {
      name: "folder_id",
      displayName: "Folder ID",
      type: "string",
      description: "Limit listing or upload parent to this folder.",
      displayOptions: { show: { operation: ["list_files", "upload_file"] } },
      visibility: "both",
    },
    {
      name: "page_size",
      displayName: "Page Size",
      type: "number",
      default: 50,
      description: "Max files to return (1–1000).",
      displayOptions: { show: { operation: ["list_files"] } },
      visibility: "both",
    },
    {
      name: "page_token",
      displayName: "Page Token",
      type: "string",
      description: "Continue from a previous list_files next_page_token.",
      displayOptions: { show: { operation: ["list_files"] } },
      visibility: "both",
    },
    {
      name: "include_shared_drives",
      displayName: "Include Shared Drives",
      type: "boolean",
      default: true,
      displayOptions: { show: { operation: ["list_files", "download_file", "upload_file"] } },
      visibility: "both",
    },
    {
      name: "file_name",
      displayName: "File Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["upload_file"] } },
      visibility: "both",
    },
    {
      name: "mime_type",
      displayName: "MIME Type",
      type: "string",
      default: "application/octet-stream",
      displayOptions: { show: { operation: ["upload_file"] } },
      visibility: "both",
    },
    {
      name: "content_base64",
      displayName: "Content (Base64)",
      type: "string",
      required: true,
      description: "File contents as base64 (optionally data:...;base64, prefix).",
      displayOptions: { show: { operation: ["upload_file"] } },
      visibility: "both",
    },
    {
      name: "file_id",
      displayName: "File ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["download_file"] } },
      visibility: "both",
    },
    {
      name: "export_mime_type",
      displayName: "Export MIME Type",
      type: "string",
      description:
        "For Google Docs/Sheets/Slides, export MIME (defaults to DOCX/XLSX/PPTX).",
      displayOptions: { show: { operation: ["download_file"] } },
      visibility: "both",
    },
  ],

  credentials: { type: "google_drive", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation } = ctx.input;
    const token = await getGoogleAccessToken(ctx.credentials || {}, [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
    ]);
    const supportsAllDrives = ctx.input.include_shared_drives !== false;

    switch (operation) {
      case "list_files": {
        const pageSize = Math.min(Math.max(Number(ctx.input.page_size) || 50, 1), 1000);
        const parts: string[] = ["trashed = false"];
        if (ctx.input.folder_id) {
          parts.push(`'${String(ctx.input.folder_id).replace(/'/g, "\\'")}' in parents`);
        }
        if (ctx.input.query) {
          parts.push(`(${ctx.input.query})`);
        }
        const params = new URLSearchParams({
          q: parts.join(" and "),
          pageSize: String(pageSize),
          fields:
            "nextPageToken,files(id,name,mimeType,parents,modifiedTime,size,webViewLink,driveId)",
          supportsAllDrives: String(supportsAllDrives),
          includeItemsFromAllDrives: String(supportsAllDrives),
        });
        if (ctx.input.page_token) params.set("pageToken", String(ctx.input.page_token));

        const data = await driveJson(token, `/files?${params.toString()}`);
        const files = (data.files || []).map((f: any) => ({
          id: f.id,
          name: f.name,
          mime_type: f.mimeType,
          parents: f.parents || [],
          modified_time: f.modifiedTime || null,
          size: f.size != null ? Number(f.size) : null,
          web_view_link: f.webViewLink || null,
          drive_id: f.driveId || null,
        }));
        return {
          files,
          total: files.length,
          next_page_token: data.nextPageToken || null,
        };
      }

      case "upload_file": {
        const fileName = ctx.input.file_name;
        if (!fileName) throw new Error("file_name is required.");
        const mimeType = ctx.input.mime_type || "application/octet-stream";
        if (!ctx.input.content_base64) throw new Error("content_base64 is required.");
        const bytes = decodeBase64Content(String(ctx.input.content_base64));

        const metadata: Record<string, any> = { name: fileName, mimeType };
        if (ctx.input.folder_id) metadata.parents = [ctx.input.folder_id];

        const boundary = `dypai_${crypto.randomUUID().replace(/-/g, "")}`;
        const metaPart =
          `--${boundary}\r\n` +
          `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
          `${JSON.stringify(metadata)}\r\n`;
        const binaryHeader =
          `--${boundary}\r\n` +
          `Content-Type: ${mimeType}\r\n` +
          `Content-Transfer-Encoding: binary\r\n\r\n`;
        const footer = `\r\n--${boundary}--`;

        const encoder = new TextEncoder();
        const head = encoder.encode(metaPart + binaryHeader);
        const tail = encoder.encode(footer);
        const body = new Uint8Array(head.length + bytes.length + tail.length);
        body.set(head, 0);
        body.set(bytes, head.length);
        body.set(tail, head.length + bytes.length);

        const uploadParams = new URLSearchParams({
          uploadType: "multipart",
          fields: "id,name,mimeType,parents,modifiedTime,size,webViewLink",
          supportsAllDrives: String(supportsAllDrives),
        });

        const response = await fetch(`${DRIVE_UPLOAD}/files?${uploadParams}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": `multipart/related; boundary=${boundary}`,
          },
          body,
        });
        const data = (await response.json().catch(() => ({}))) as any;
        if (!response.ok) {
          throw new Error(googleApiErrorMessage("Google Drive", response.status, data));
        }

        return {
          id: data.id,
          name: data.name,
          mime_type: data.mimeType,
          parents: data.parents || [],
          modified_time: data.modifiedTime || null,
          size: data.size != null ? Number(data.size) : bytes.byteLength,
          web_view_link: data.webViewLink || null,
        };
      }

      case "download_file": {
        const fileId = ctx.input.file_id;
        if (!fileId) throw new Error("file_id is required.");

        const metaParams = new URLSearchParams({
          fields: "id,name,mimeType,size,modifiedTime,webViewLink",
          supportsAllDrives: String(supportsAllDrives),
        });
        const meta = await driveJson(token, `/files/${encodeURIComponent(fileId)}?${metaParams}`);

        const isGoogleDoc = String(meta.mimeType || "").startsWith("application/vnd.google-apps.");
        let contentBytes: Uint8Array;
        let contentMime = meta.mimeType;

        if (isGoogleDoc) {
          const exportMime =
            ctx.input.export_mime_type ||
            GOOGLE_WORKSPACE_EXPORT[meta.mimeType];
          if (!exportMime) {
            throw new Error(
              `Google Workspace file type '${meta.mimeType}' is not exportable. Provide export_mime_type.`
            );
          }
          contentMime = exportMime;
          const exportUrl =
            `${DRIVE_API}/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exportMime)}`;
          const response = await fetch(exportUrl, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(googleApiErrorMessage("Google Drive", response.status, data));
          }
          contentBytes = new Uint8Array(await response.arrayBuffer());
        } else {
          const mediaParams = new URLSearchParams({
            alt: "media",
            supportsAllDrives: String(supportsAllDrives),
          });
          const response = await fetch(
            `${DRIVE_API}/files/${encodeURIComponent(fileId)}?${mediaParams}`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(googleApiErrorMessage("Google Drive", response.status, data));
          }
          contentBytes = new Uint8Array(await response.arrayBuffer());
        }

        if (contentBytes.byteLength > MAX_BINARY_BYTES) {
          throw new Error(
            `Downloaded file exceeds maximum size of ${MAX_BINARY_BYTES} bytes.`
          );
        }

        return {
          id: meta.id,
          name: meta.name,
          mime_type: contentMime,
          size: contentBytes.byteLength,
          modified_time: meta.modifiedTime || null,
          web_view_link: meta.webViewLink || null,
          content_base64: bytesToBase64(contentBytes),
        };
      }

      default:
        throw new Error(`Unknown Google Drive operation: ${operation}`);
    }
  },
});
