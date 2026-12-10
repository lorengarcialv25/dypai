import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getGoogleAccessToken, googleApiErrorMessage } from "../_shared/google-auth";

export const GmailCredentials = defineCredentials({
  name: "gmail",
  display_name: "Gmail",
  description:
    "Connect your Gmail account with your own Google Cloud OAuth Client (BYO).",
  icon: "https://static.dypai.es/icons/gmail.webp?v=20260812",
  logo_url: "https://static.dypai.es/icons/gmail.webp?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    client_mode: "user",
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send",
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

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1";

async function gmailJson(
  token: string,
  path: string,
  method: string = "GET",
  body?: any
): Promise<any> {
  const response = await fetch(`${GMAIL_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as any;
  if (!response.ok) {
    throw new Error(googleApiErrorMessage("Gmail", response.status, data));
  }
  return data;
}

function decodeBase64Url(data: string): string {
  const padded = data.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return atob(padded + "=".repeat(padLen));
}

function encodeBase64Url(raw: string): string {
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function headerValue(headers: Array<{ name: string; value: string }> | undefined, name: string): string | null {
  if (!headers) return null;
  const found = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found?.value ?? null;
}

type AttachmentMeta = {
  attachment_id: string;
  filename: string;
  mime_type: string;
  size: number | null;
};

function walkParts(
  part: any,
  acc: { text: string | null; html: string | null; attachments: AttachmentMeta[] }
): void {
  if (!part) return;
  const mime = String(part.mimeType || "");
  const filename = part.filename || "";
  const body = part.body || {};

  if (filename && body.attachmentId) {
    acc.attachments.push({
      attachment_id: body.attachmentId,
      filename,
      mime_type: mime,
      size: body.size != null ? Number(body.size) : null,
    });
  } else if (body.data && !filename) {
    const decoded = decodeBase64Url(body.data);
    if (mime === "text/plain" && !acc.text) acc.text = decoded;
    if (mime === "text/html" && !acc.html) acc.html = decoded;
  }

  for (const child of part.parts || []) {
    walkParts(child, acc);
  }
}

function parseMessage(message: any) {
  const headers = message.payload?.headers || [];
  const acc = { text: null as string | null, html: null as string | null, attachments: [] as AttachmentMeta[] };
  walkParts(message.payload, acc);

  // Single-part body
  if (!acc.text && !acc.html && message.payload?.body?.data) {
    const decoded = decodeBase64Url(message.payload.body.data);
    if (String(message.payload.mimeType || "").includes("html")) acc.html = decoded;
    else acc.text = decoded;
  }

  return {
    id: message.id,
    thread_id: message.threadId,
    label_ids: message.labelIds || [],
    snippet: message.snippet || "",
    subject: headerValue(headers, "Subject"),
    from: headerValue(headers, "From"),
    to: headerValue(headers, "To"),
    cc: headerValue(headers, "Cc"),
    date: headerValue(headers, "Date"),
    text: acc.text,
    html: acc.html,
    attachments: acc.attachments,
  };
}

function encodeUtf8Subject(subject: string): string {
  // RFC 2047 encoded-word for non-ASCII subjects
  if (/^[\x20-\x7E]*$/.test(subject)) return subject;
  const b64 = btoa(unescape(encodeURIComponent(subject)));
  return `=?UTF-8?B?${b64}?=`;
}

function buildRawEmail(input: Record<string, any>): string {
  const to = input.to;
  if (!to) throw new Error("to is required.");
  const subject = input.subject ?? "";
  const text = input.text ?? "";
  const html = input.html;
  const cc = input.cc;
  const bcc = input.bcc;
  const from = input.from;

  const headers: string[] = [];
  headers.push(`To: ${to}`);
  if (cc) headers.push(`Cc: ${cc}`);
  if (bcc) headers.push(`Bcc: ${bcc}`);
  if (from) headers.push(`From: ${from}`);
  headers.push(`Subject: ${encodeUtf8Subject(String(subject))}`);
  headers.push("MIME-Version: 1.0");

  if (html) {
    const boundary = `dypai_${crypto.randomUUID().replace(/-/g, "")}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const parts = [
      `--${boundary}`,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: 7bit",
      "",
      String(text || ""),
      `--${boundary}`,
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: 7bit",
      "",
      String(html),
      `--${boundary}--`,
      "",
    ];
    return headers.join("\r\n") + "\r\n\r\n" + parts.join("\r\n");
  }

  headers.push("Content-Type: text/plain; charset=UTF-8");
  return headers.join("\r\n") + "\r\n\r\n" + String(text);
}

export const GmailNode = defineNode({
  type: "gmail",
  displayName: "Gmail",
  description: "Search, read, and send email with the Gmail API.",
  icon: "https://static.dypai.es/icons/gmail.webp?v=20260812",
  logo_url: "https://static.dypai.es/icons/gmail.webp?v=20260812",
  color: "#EA4335",
  version: "0.0.1",
  category: "Communication",

  parameters: [
    {
      name: "credential_id",
      displayName: "Gmail Credentials",
      type: "credentialsSelect",
      credentialType: "gmail",
      required: true,
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "search_messages",
      options: [
        { name: "Search Messages", value: "search_messages" },
        { name: "Get Message", value: "get_message" },
        { name: "Send Email", value: "send_email" },
      ],
      visibility: "both",
    },
    {
      name: "query",
      displayName: "Search Query",
      type: "string",
      description: "Gmail search syntax, e.g. from:boss@example.com is:unread",
      displayOptions: { show: { operation: ["search_messages"] } },
      visibility: "both",
    },
    {
      name: "label_ids",
      displayName: "Label IDs",
      type: "string",
      description: "Comma-separated label IDs (e.g. INBOX,UNREAD).",
      displayOptions: { show: { operation: ["search_messages"] } },
      visibility: "both",
    },
    {
      name: "max_results",
      displayName: "Max Results",
      type: "number",
      default: 20,
      description: "1–100.",
      displayOptions: { show: { operation: ["search_messages"] } },
      visibility: "both",
    },
    {
      name: "page_token",
      displayName: "Page Token",
      type: "string",
      displayOptions: { show: { operation: ["search_messages"] } },
      visibility: "both",
    },
    {
      name: "message_id",
      displayName: "Message ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_message"] } },
      visibility: "both",
    },
    {
      name: "to",
      displayName: "To",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "cc",
      displayName: "Cc",
      type: "string",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "bcc",
      displayName: "Bcc",
      type: "string",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "from",
      displayName: "From",
      type: "string",
      description: "Optional From header (must be an allowed send-as alias).",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "subject",
      displayName: "Subject",
      type: "string",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "text",
      displayName: "Text Body",
      type: "string",
      typeOptions: { rows: 4 },
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "html",
      displayName: "HTML Body",
      type: "string",
      typeOptions: { rows: 6 },
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
  ],

  credentials: { type: "gmail", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation } = ctx.input;
    const token = await getGoogleAccessToken(ctx.credentials || {}, [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send",
    ]);

    switch (operation) {
      case "search_messages": {
        const maxResults = Math.min(Math.max(Number(ctx.input.max_results) || 20, 1), 100);
        const params = new URLSearchParams({ maxResults: String(maxResults) });
        if (ctx.input.query) params.set("q", String(ctx.input.query));
        if (ctx.input.label_ids) {
          for (const label of String(ctx.input.label_ids).split(",").map((s) => s.trim()).filter(Boolean)) {
            params.append("labelIds", label);
          }
        }
        if (ctx.input.page_token) params.set("pageToken", String(ctx.input.page_token));

        const list = await gmailJson(token, `/users/me/messages?${params}`);
        const messages = list.messages || [];
        const detailed = [];
        for (const item of messages) {
          const full = await gmailJson(
            token,
            `/users/me/messages/${encodeURIComponent(item.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`
          );
          const headers = full.payload?.headers || [];
          detailed.push({
            id: full.id,
            thread_id: full.threadId,
            snippet: full.snippet || "",
            label_ids: full.labelIds || [],
            subject: headerValue(headers, "Subject"),
            from: headerValue(headers, "From"),
            to: headerValue(headers, "To"),
            date: headerValue(headers, "Date"),
          });
        }

        return {
          messages: detailed,
          total: detailed.length,
          result_size_estimate: list.resultSizeEstimate ?? detailed.length,
          next_page_token: list.nextPageToken || null,
        };
      }

      case "get_message": {
        const messageId = ctx.input.message_id;
        if (!messageId) throw new Error("message_id is required.");
        const full = await gmailJson(
          token,
          `/users/me/messages/${encodeURIComponent(messageId)}?format=full`
        );
        return parseMessage(full);
      }

      case "send_email": {
        const raw = buildRawEmail(ctx.input);
        // Gmail expects base64url of UTF-8 bytes
        const utf8 = unescape(encodeURIComponent(raw));
        const encoded = encodeBase64Url(utf8);
        const sent = await gmailJson(token, `/users/me/messages/send`, "POST", { raw: encoded });
        return {
          id: sent.id,
          thread_id: sent.threadId,
          label_ids: sent.labelIds || [],
        };
      }

      default:
        throw new Error(`Unknown Gmail operation: ${operation}`);
    }
  },
});
