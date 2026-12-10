import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";
import { resendApi } from "../_shared/resend-connector";

// ─── Credentials ─────────────────────────────────────────────────

export const ResendCredentials = defineCredentials({
  name: "resend",
  display_name: "Resend API",
  description: "API key for Resend email service.",
  logo_url: "https://static.dypai.es/icons/resend-icon-black.svg?v=20260812",
  logo_url_dark: "https://static.dypai.es/icons/resend-icon-white.svg?v=20260812",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "API Key",
        type: "string",
        required: true,
        description: "Resend API key (re_...)",
        placeholder: "re_123456789",
      },
    ],
  },
});

// ─── Node Definition ─────────────────────────────────────────────

export const ResendNode = defineNode({
  type: "resend",
  displayName: "Resend",
  description: "Envío de correos electrónicos transaccionales a través de la API de Resend.",
  icon: "https://static.dypai.es/icons/resend-icon-black.svg?v=20260812",
  logo_url: "https://static.dypai.es/icons/resend-icon-black.svg?v=20260812",
  logo_url_dark: "https://static.dypai.es/icons/resend-icon-white.svg?v=20260812",
  color: "#000000",
  version: "0.0.1",
  category: "Communication",

  parameters: [
    {
      name: "credential_id",
      displayName: "Resend Credentials",
      type: "credentialsSelect",
      credentialType: "resend",
      required: true,
      description: "Select your Resend API credentials.",
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "send_email",
      options: [
        { name: "Send Email", value: "send_email", description: "Send a single email." },
        { name: "Send Batch", value: "send_batch", description: "Send multiple emails in one request." },
        { name: "Get Email", value: "get_email", description: "Retrieve email details by ID." },
        { name: "List Emails", value: "list_emails", description: "List sent emails." },
      ],
      visibility: "both",
    },

    // ── Send Email ──
    {
      name: "from",
      displayName: "From",
      type: "string",
      required: true,
      placeholder: "DYPAI <noreply@dypai.ai>",
      description: "Sender address. Format: Name <email> or just email.",
      displayOptions: { show: { operation: ["send_email", "send_batch"] } },
      visibility: "both",
    },
    {
      name: "to",
      displayName: "To",
      type: "string",
      required: true,
      placeholder: "user@example.com",
      description: "Recipient email(s). Comma-separated for multiple.",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "subject",
      displayName: "Subject",
      type: "string",
      required: true,
      placeholder: "Welcome to DYPAI",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "body_type",
      displayName: "Body Type",
      type: "options",
      default: "html",
      options: [
        { name: "HTML", value: "html" },
        { name: "Plain Text", value: "text" },
      ],
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "html",
      displayName: "HTML Body",
      type: "string",
      typeOptions: { widget: "code_editor", language: "html", rows: 10 },
      displayOptions: { show: { operation: ["send_email"], body_type: ["html"] } },
      visibility: "both",
    },
    {
      name: "text",
      displayName: "Text Body",
      type: "string",
      typeOptions: { rows: 5 },
      displayOptions: { show: { operation: ["send_email"], body_type: ["text"] } },
      visibility: "both",
    },
    {
      name: "cc",
      displayName: "CC",
      type: "string",
      placeholder: "cc@example.com",
      description: "CC recipients. Comma-separated.",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "bcc",
      displayName: "BCC",
      type: "string",
      placeholder: "bcc@example.com",
      description: "BCC recipients. Comma-separated.",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "reply_to",
      displayName: "Reply-To",
      type: "string",
      placeholder: "support@dypai.ai",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "headers",
      displayName: "Custom Headers",
      type: "json",
      typeOptions: { widget: "json_editor" },
      default: "{}",
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },
    {
      name: "tags",
      displayName: "Tags",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description: 'Array of { name, value } objects for tracking.',
      placeholder: '[{ "name": "category", "value": "welcome" }]',
      displayOptions: { show: { operation: ["send_email"] } },
      visibility: "both",
    },

    // ── Batch ──
    {
      name: "emails",
      displayName: "Emails",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description: "Array of email objects with from, to, subject, html/text.",
      displayOptions: { show: { operation: ["send_batch"] } },
      visibility: "both",
    },

    // ── Get / List ──
    {
      name: "email_id",
      displayName: "Email ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_email"] } },
      visibility: "both",
    },
  ],

  credentials: { type: "resend", required: true },

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, body_type, html, text, emails } = params;

    // ── send_email: body no puede estar vacío según body_type ─────────────────
    if (operation === "send_email") {
      if (body_type === "html" || !body_type) {
        const hasPlaceholder = typeof html === "string" && html.includes("${");
        if (!html && !hasPlaceholder) {
          issues.push({
            error: "parameter_missing",
            detail: "'HTML Body' es obligatorio cuando body_type=html.",
          });
        }
      }
      if (body_type === "text") {
        const hasPlaceholder = typeof text === "string" && text.includes("${");
        if (!text && !hasPlaceholder) {
          issues.push({
            error: "parameter_missing",
            detail: "'Text Body' es obligatorio cuando body_type=text.",
          });
        }
      }
    }

    // ── send_batch: emails no puede estar vacío ───────────────────────────────
    if (operation === "send_batch") {
      const hasPlaceholder = typeof emails === "string" && emails.includes("${");
      const isEmpty =
        !emails ||
        (Array.isArray(emails) && emails.length === 0);
      if (isEmpty && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'Emails' no puede estar vacío para send_batch. Debe ser un array de objetos email.",
        });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, ...params } = ctx.input;
    const apiKey = ctx.credentials?.apiKey;
    if (!apiKey) throw new Error("Resend API key is required. Please select valid credentials.");

    switch (operation) {
      case "send_email": {
        const { from, to, subject, body_type, html, text, cc, bcc, reply_to, headers, tags } = params;
        if (!from || !to || !subject) throw new Error("From, To, and Subject are required.");

        const body: Record<string, any> = {
          from,
          to: to.split(",").map((e: string) => e.trim()),
          subject,
        };

        if (body_type === "html") body.html = html || "";
        else body.text = text || "";

        if (cc) body.cc = cc.split(",").map((e: string) => e.trim());
        if (bcc) body.bcc = bcc.split(",").map((e: string) => e.trim());
        if (reply_to) body.reply_to = reply_to.split(",").map((e: string) => e.trim());
        if (headers && typeof headers === "object" && Object.keys(headers).length > 0) body.headers = headers;
        if (tags && Array.isArray(tags) && tags.length > 0) body.tags = tags;

        return resendApi(apiKey, "POST", "/emails", body, "Resend error");
      }

      case "send_batch": {
        const { from, emails } = params;
        const emailList = Array.isArray(emails) ? emails : JSON.parse(emails || "[]");
        if (!emailList.length) throw new Error("At least one email is required for batch send.");

        // Inject 'from' into each email if not already set
        const prepared = emailList.map((e: any) => ({ from: from || e.from, ...e }));

        return resendApi(apiKey, "POST", "/emails/batch", prepared, "Resend batch error");
      }

      case "get_email": {
        const { email_id } = params;
        if (!email_id) throw new Error("Email ID is required.");

        return resendApi(apiKey, "GET", `/emails/${email_id}`, undefined, "Resend error");
      }

      case "list_emails":
        return resendApi(apiKey, "GET", "/emails", undefined, "Resend error");

      default:
        throw new Error(`Unknown Resend operation: ${operation}`);
    }
  },
});
