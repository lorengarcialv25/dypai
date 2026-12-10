import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// The connector runtime handles transport (auth, retry, timeout, SSRF host
// guard). isError reproduces SendGrid's error detail extraction; 202 (Accepted)
// and 204 (No Content) are SUCCESS, and any empty/null body maps to { ok: true }.
const SENDGRID_SPEC: ConnectorSpec = {
  name: "SendGrid",
  baseUrl: "https://api.sendgrid.com/v3",
  auth: { type: "bearer", field: "apiKey" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    let detail: any = res.body;
    if (res.body && typeof res.body === "object") {
      detail = res.body.errors?.[0]?.message || res.body.message || JSON.stringify(res.body);
    }
    return `SendGrid API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) =>
    res.status === 202 || res.status === 204 || body == null ? { ok: true } : body,
};

async function sendgridApi(
  apiKey: string,
  method: string,
  path: string,
  body?: any,
): Promise<any> {
  return callConnector(SENDGRID_SPEC, { method, path, body }, { apiKey });
}

// ─── Node Definition ─────────────────────────────────────────────

export const SendGridNode = defineNode({
  type: "sendgrid",
  displayName: "SendGrid (Twilio)",
  description: "Send transactional emails and manage contacts and lists with SendGrid by Twilio.",
  icon: "https://static.dypai.es/icons/sendgrid.svg",
  logo_url: "https://static.dypai.es/icons/sendgrid.svg",
  color: "#1A82E2",
  version: "1.0.0",
  category: "Communication",
  callableByAgent: true,

  credentials: { type: "sendgrid", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Email", value: "email" },
        { name: "Contact", value: "contact" },
        { name: "List", value: "list" },
      ],
      default: "email",
      required: true,
    },
    // ── Email operations ─────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [{ name: "Send Email", value: "send_email" }],
      default: "send_email",
      required: true,
      displayOptions: { show: { resource: ["email"] } },
    },
    // ── Contact operations ───────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create or Update", value: "upsert_contact" },
        { name: "Get", value: "get_contact" },
        { name: "Get Many", value: "get_contacts" },
        { name: "Delete", value: "delete_contact" },
      ],
      default: "upsert_contact",
      required: true,
      displayOptions: { show: { resource: ["contact"] } },
    },
    // ── List operations ──────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_list" },
        { name: "Get", value: "get_list" },
        { name: "Get Many", value: "get_lists" },
        { name: "Update", value: "update_list" },
        { name: "Delete", value: "delete_list" },
      ],
      default: "get_lists",
      required: true,
      displayOptions: { show: { resource: ["list"] } },
    },
    // ── Email params ─────────────────────────────────────
    {
      name: "to",
      displayName: "To",
      type: "string",
      required: true,
      description: "Recipient email(s), comma-separated.",
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "from_email",
      displayName: "From Email",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "from_name",
      displayName: "From Name",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "subject",
      displayName: "Subject",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "content_type",
      displayName: "Content Type",
      type: "options",
      options: [
        { name: "HTML", value: "text/html" },
        { name: "Plain Text", value: "text/plain" },
      ],
      default: "text/html",
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "body",
      displayName: "Body",
      type: "string",
      required: true,
      description: "Email body (HTML or plain text).",
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "template_id",
      displayName: "Dynamic Template ID",
      type: "string",
      required: false,
      description: "SendGrid dynamic template ID. If set, subject and body are ignored.",
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "template_data",
      displayName: "Template Data",
      type: "json",
      required: false,
      description: "Dynamic template variables as JSON.",
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "cc",
      displayName: "CC",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "bcc",
      displayName: "BCC",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["send_email"] } },
    },
    {
      name: "reply_to",
      displayName: "Reply To",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["send_email"] } },
    },
    // ── Contact params ───────────────────────────────────
    {
      name: "email",
      displayName: "Email",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["upsert_contact", "get_contact", "delete_contact"] } },
    },
    {
      name: "first_name",
      displayName: "First Name",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["upsert_contact"] } },
    },
    {
      name: "last_name",
      displayName: "Last Name",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["upsert_contact"] } },
    },
    {
      name: "custom_fields",
      displayName: "Custom Fields",
      type: "json",
      required: false,
      description: "Custom fields as JSON object.",
      displayOptions: { show: { operation: ["upsert_contact"] } },
    },
    // ── List params ──────────────────────────────────────
    {
      name: "list_name",
      displayName: "List Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_list", "update_list"] } },
    },
    {
      name: "list_id",
      displayName: "List ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_list", "update_list", "delete_list"] } },
    },
    {
      name: "contact_id",
      displayName: "Contact ID",
      type: "string",
      required: false,
      description: "Contact ID (alternative to email for get/delete).",
      displayOptions: { show: { operation: ["get_contact", "delete_contact"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["get_contacts", "get_lists"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation } = ctx.input;
    const apiKey = ctx.credentials.apiKey || ctx.credentials.token || "";

    switch (operation) {
      // ── Email ────────────────────────────────────────────
      case "send_email": {
        const { to, from_email, from_name, subject, content_type, body, template_id, template_data, cc, bcc, reply_to } = ctx.input;
        const toEmails = to.split(",").map((e: string) => ({ email: e.trim() }));
        const personalizations: any = [{ to: toEmails }];
        if (cc) personalizations[0].cc = cc.split(",").map((e: string) => ({ email: e.trim() }));
        if (bcc) personalizations[0].bcc = bcc.split(",").map((e: string) => ({ email: e.trim() }));

        if (template_id) {
          const dynData = template_data ? (typeof template_data === "string" ? JSON.parse(template_data) : template_data) : {};
          personalizations[0].dynamic_template_data = dynData;
        }

        const payload: any = {
          personalizations,
          from: { email: from_email, ...(from_name ? { name: from_name } : {}) },
        };

        if (template_id) {
          payload.template_id = template_id;
        } else {
          payload.subject = subject;
          payload.content = [{ type: content_type || "text/html", value: body }];
        }

        if (reply_to) payload.reply_to = { email: reply_to };

        await sendgridApi(apiKey, "POST", "/mail/send", payload);
        return { sent: true, to, subject: template_id ? "(template)" : subject };
      }

      // ── Contacts ─────────────────────────────────────────
      case "upsert_contact": {
        const { email, first_name, last_name, custom_fields } = ctx.input;
        const contact: any = { email };
        if (first_name) contact.first_name = first_name;
        if (last_name) contact.last_name = last_name;
        if (custom_fields) {
          contact.custom_fields = typeof custom_fields === "string" ? JSON.parse(custom_fields) : custom_fields;
        }
        return sendgridApi(apiKey, "PUT", "/marketing/contacts", { contacts: [contact] });
      }
      case "get_contact": {
        const { contact_id, email } = ctx.input;
        if (contact_id) return sendgridApi(apiKey, "GET", `/marketing/contacts/${contact_id}`);
        const result = await sendgridApi(apiKey, "POST", "/marketing/contacts/search", {
          query: `email = '${email}'`,
        });
        return result.result?.[0] || null;
      }
      case "get_contacts":
        return sendgridApi(apiKey, "GET", "/marketing/contacts");
      case "delete_contact": {
        const { contact_id, email } = ctx.input;
        let id = contact_id;
        if (!id && email) {
          const search = await sendgridApi(apiKey, "POST", "/marketing/contacts/search", {
            query: `email = '${email}'`,
          });
          id = search.result?.[0]?.id;
        }
        if (!id) throw new Error("Contact not found.");
        return sendgridApi(apiKey, "DELETE", `/marketing/contacts?ids=${id}`);
      }

      // ── Lists ────────────────────────────────────────────
      case "create_list":
        return sendgridApi(apiKey, "POST", "/marketing/lists", { name: ctx.input.list_name });
      case "get_list":
        return sendgridApi(apiKey, "GET", `/marketing/lists/${ctx.input.list_id}`);
      case "get_lists":
        return sendgridApi(apiKey, "GET", "/marketing/lists");
      case "update_list":
        return sendgridApi(apiKey, "PATCH", `/marketing/lists/${ctx.input.list_id}`, { name: ctx.input.list_name });
      case "delete_list":
        return sendgridApi(apiKey, "DELETE", `/marketing/lists/${ctx.input.list_id}`);

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Invalid SendGrid API key. Check your credentials.";
    if (msg.includes("403")) return "SendGrid API key lacks permissions for this operation.";
    return msg;
  },
});
