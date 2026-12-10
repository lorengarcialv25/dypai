import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getGoogleAccessToken, googleApiErrorMessage } from "../_shared/google-auth";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

const SCOPES = [
  "https://www.googleapis.com/auth/documents",
  // drive.file is needed to create the doc inside a folder and to delete it.
  "https://www.googleapis.com/auth/drive.file",
];

// ─── Credentials ─────────────────────────────────────────────────

export const GoogleDocsCredentials = defineCredentials({
  name: "google_docs",
  display_name: "Google Docs",
  description: "Connect your Google account to create and edit Google Docs.",
  icon: "lucide:file-text",
  logo_url: "https://static.dypai.es/icons/google-docs.png?v=20260812",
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
      {
        name: "auth_type",
        displayName: "Auth Type",
        type: "string",
        required: true,
        description: "oauth2 or service_account",
      },
      {
        name: "service_account_json",
        displayName: "Service Account JSON",
        type: "string",
        required: false,
        description: "Full service account JSON. Only for auth_type=service_account.",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

const DOCS_SPEC: ConnectorSpec = {
  name: "Google Docs",
  baseUrl: "https://docs.googleapis.com/v1",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => (res.ok ? null : googleApiErrorMessage("Google Docs", res.status, res.body)),
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

// Creating a doc inside a folder and deleting it are Drive operations; the
// Docs API can only create at the account root.
const DRIVE_SPEC: ConnectorSpec = { ...DOCS_SPEC, baseUrl: "https://www.googleapis.com/drive/v3" };

const docsApi = (token: string, method: string, path: string, body?: any, query?: Record<string, any>) =>
  callConnector(DOCS_SPEC, { method, path, body, query }, { token });

const driveApi = (token: string, method: string, path: string, body?: any, query?: Record<string, any>) =>
  callConnector(DRIVE_SPEC, { method, path, body, query }, { token });

/** Accepts a full Docs URL or a bare document ID. */
export function extractDocumentId(value: string): string {
  if (!value) throw new Error("A document ID or URL is required.");
  const m = String(value).match(/\/document\/d\/([a-zA-Z0-9-_]+)/);
  return m ? m[1] : String(value).trim();
}

/**
 * Flattens the Docs structural content into plain text. Walks paragraphs and
 * tables; ignores positioned objects and inline images, which have no text.
 */
export function documentToPlainText(doc: any): string {
  const out: string[] = [];
  const walk = (elements: any[] | undefined) => {
    for (const el of elements ?? []) {
      if (el.paragraph?.elements) {
        for (const pe of el.paragraph.elements) {
          if (pe.textRun?.content) out.push(pe.textRun.content);
        }
      }
      if (el.table?.tableRows) {
        for (const row of el.table.tableRows) {
          for (const cell of row.tableCells ?? []) walk(cell.content);
        }
      }
      if (el.tableOfContents?.content) walk(el.tableOfContents.content);
    }
  };
  walk(doc?.body?.content);
  return out.join("");
}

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

export const GoogleDocsNode = defineNode({
  type: "google_docs",
  displayName: "Google Docs",
  description: "Create, read and edit Google Docs documents.",
  icon: "https://static.dypai.es/icons/google-docs.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-docs.png?v=20260812",
  color: "#4285F4",
  version: "1.0.0",
  category: "Productivity",
  callableByAgent: true,

  credentials: { type: "google_docs", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "document_create" },
        { name: "Get", value: "document_get" },
        { name: "Append Text", value: "document_append_text" },
        { name: "Insert Text", value: "document_insert_text" },
        { name: "Replace Text", value: "document_replace_text" },
        { name: "Batch Update (raw)", value: "document_batch_update" },
        { name: "Delete", value: "document_delete" },
      ],
      default: "document_create",
      required: true,
    },

    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["document_create"] } },
    },
    {
      name: "folder_id",
      displayName: "Folder ID",
      type: "string",
      required: false,
      description: "Google Drive folder to create the document in. Leave empty for My Drive root.",
      displayOptions: { show: { operation: ["document_create"] } },
    },
    {
      name: "initial_content",
      displayName: "Initial Content",
      type: "string",
      required: false,
      typeOptions: { rows: 5 },
      description: "Text inserted into the new document right after creating it.",
      displayOptions: { show: { operation: ["document_create"] } },
    },
    {
      name: "document_id",
      displayName: "Document",
      type: "string",
      required: true,
      description: "Document ID or full Google Docs URL.",
      displayOptions: {
        show: {
          operation: [
            "document_get",
            "document_append_text",
            "document_insert_text",
            "document_replace_text",
            "document_batch_update",
            "document_delete",
          ],
        },
      },
    },
    {
      name: "output_format",
      displayName: "Output",
      type: "options",
      options: [
        { name: "Plain Text", value: "text" },
        { name: "Full Structure", value: "structured" },
      ],
      default: "text",
      description: "Plain Text flattens the document into a single string.",
      displayOptions: { show: { operation: ["document_get"] } },
    },

    // ── Text editing ─────────────────────────────────────
    {
      name: "text",
      displayName: "Text",
      type: "string",
      required: true,
      typeOptions: { rows: 4 },
      displayOptions: { show: { operation: ["document_append_text", "document_insert_text"] } },
    },
    {
      name: "index",
      displayName: "Index",
      type: "number",
      required: true,
      description: "1-based character offset in the document body. Index 1 is the very start.",
      displayOptions: { show: { operation: ["document_insert_text"] } },
    },
    {
      name: "search_text",
      displayName: "Find",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["document_replace_text"] } },
    },
    {
      name: "replace_text",
      displayName: "Replace With",
      type: "string",
      required: false,
      description: "Leave empty to delete every occurrence of the search text.",
      displayOptions: { show: { operation: ["document_replace_text"] } },
    },
    {
      name: "match_case",
      displayName: "Match Case",
      type: "boolean",
      default: true,
      displayOptions: { show: { operation: ["document_replace_text"] } },
    },
    {
      name: "requests",
      displayName: "Requests",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Array of raw Docs API batchUpdate requests, e.g. [{"insertPageBreak":{"location":{"index":1}}}].',
      displayOptions: { show: { operation: ["document_batch_update"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const token = await getGoogleAccessToken(ctx.credentials, SCOPES);

    switch (operation) {
      case "document_create": {
        // Created through Drive so `parents` can place it in a folder.
        const doc = await driveApi(token, "POST", "/files", {
          name: i.title,
          mimeType: "application/vnd.google-apps.document",
          ...(i.folder_id ? { parents: [i.folder_id] } : {}),
        });
        if (i.initial_content) {
          await docsApi(token, "POST", `/documents/${doc.id}:batchUpdate`, {
            requests: [{ insertText: { text: i.initial_content, location: { index: 1 } } }],
          });
        }
        return {
          documentId: doc.id,
          title: doc.name ?? i.title,
          url: `https://docs.google.com/document/d/${doc.id}/edit`,
        };
      }

      case "document_get": {
        const id = extractDocumentId(i.document_id);
        const doc = await docsApi(token, "GET", `/documents/${id}`);
        if (i.output_format === "structured") return doc;
        return {
          documentId: doc.documentId ?? id,
          title: doc.title,
          content: documentToPlainText(doc),
          url: `https://docs.google.com/document/d/${doc.documentId ?? id}/edit`,
        };
      }

      case "document_append_text": {
        const id = extractDocumentId(i.document_id);
        // endOfSegmentLocation with an empty segmentId targets the end of the
        // body, so no index lookup is needed.
        const res = await docsApi(token, "POST", `/documents/${id}:batchUpdate`, {
          requests: [{ insertText: { text: i.text, endOfSegmentLocation: { segmentId: "" } } }],
        });
        return { documentId: id, replies: res.replies ?? [], ok: true };
      }

      case "document_insert_text": {
        const id = extractDocumentId(i.document_id);
        const res = await docsApi(token, "POST", `/documents/${id}:batchUpdate`, {
          requests: [{ insertText: { text: i.text, location: { index: i.index } } }],
        });
        return { documentId: id, replies: res.replies ?? [], ok: true };
      }

      case "document_replace_text": {
        const id = extractDocumentId(i.document_id);
        const res = await docsApi(token, "POST", `/documents/${id}:batchUpdate`, {
          requests: [{
            replaceAllText: {
              replaceText: i.replace_text ?? "",
              containsText: { text: i.search_text, matchCase: i.match_case !== false },
            },
          }],
        });
        return {
          documentId: id,
          occurrences_changed: res.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0,
          ok: true,
        };
      }

      case "document_batch_update": {
        const id = extractDocumentId(i.document_id);
        const requests = parseJson(i.requests, "requests");
        if (!Array.isArray(requests)) throw new Error("'requests' must be a JSON array of Docs API requests.");
        const res = await docsApi(token, "POST", `/documents/${id}:batchUpdate`, { requests });
        return { documentId: id, replies: res.replies ?? [], ok: true };
      }

      case "document_delete": {
        const id = extractDocumentId(i.document_id);
        await driveApi(token, "DELETE", `/files/${id}`);
        return { ok: true, documentId: id };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "document_insert_text" && params.index !== undefined && params.index !== "") {
      const n = Number(params.index);
      // The Docs body always starts at index 1; index 0 is the document node itself.
      if (Number.isFinite(n) && n < 1) {
        issues.push({ error: "invalid_parameter", detail: "'index' must be 1 or greater (index 1 is the start of the body)." });
      }
    }

    if (params.operation === "document_batch_update" && typeof params.requests === "string" && params.requests.trim()) {
      try {
        if (!Array.isArray(JSON.parse(params.requests))) {
          issues.push({ error: "invalid_parameter", detail: "'requests' must be a JSON array." });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'requests' is not valid JSON." });
      }
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Google Docs rejected the token. Reconnect your Google account.";
    if (msg.includes("403")) return "Missing permissions. Check that the Google Docs and Drive APIs are enabled and the scopes are granted.";
    if (msg.includes("404")) return "Document not found. Check the document ID or URL.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    has_document_id: Boolean(input.document_id),
  }),
});
