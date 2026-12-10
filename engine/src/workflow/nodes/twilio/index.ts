import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const TwilioCredentials = defineCredentials({
  name: "twilio",
  display_name: "Twilio",
  description: "Account SID and Auth Token for the Twilio API (SMS, Voice, WhatsApp).",
  logo_url: "https://static.dypai.es/icons/twilio.svg?v=20260812",
  schema_json: {
    properties: [
      {
        name: "accountSid",
        displayName: "Account SID",
        type: "string",
        required: true,
        description: "Your Twilio Account SID (AC...).",
        placeholder: "AC...",
      },
      {
        name: "authToken",
        displayName: "Auth Token",
        type: "string",
        required: true,
        description: "Your Twilio Auth Token.",
        placeholder: "",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

// Base URL is templated per account; auth is HTTP Basic over the precomputed
// btoa(accountSid:authToken). The connector runtime handles transport; isError
// reproduces Twilio's `{message|detail}` error format. POST bodies are
// form-urlencoded strings (passed verbatim), so the runtime won't add a JSON
// Content-Type — the wrapper sets x-www-form-urlencoded explicitly.
const TWILIO_SPEC: ConnectorSpec = {
  name: "Twilio",
  baseUrl: (creds) => `https://api.twilio.com/2010-04-01/Accounts/${creds.accountSid}`,
  auth: { type: "basic", field: "auth" },
  isError: (res) => {
    if (res.ok) return null;
    const msg = res.body?.message || res.body?.detail || `HTTP ${res.status}`;
    return `Twilio API error (${res.status}): ${msg}`;
  },
};

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function twilioRequest(
  accountSid: string,
  authToken: string,
  endpoint: string,
  method: string,
  body?: URLSearchParams,
  signal?: AbortSignal,
): Promise<any> {
  const auth = btoa(`${accountSid}:${authToken}`);
  return callConnector(
    TWILIO_SPEC,
    {
      method,
      path: endpoint,
      body: body ? body.toString() : undefined,
      headers: body ? { "Content-Type": "application/x-www-form-urlencoded" } : undefined,
      abortSignal: signal,
    },
    { accountSid, auth },
  );
}

// ─── Node Definition ─────────────────────────────────────────────

export const TwilioNode = defineNode({
  type: "twilio",
  displayName: "Twilio",
  description: "Send SMS, MMS, WhatsApp messages and make voice calls via the Twilio API.",
  logo_url: "https://static.dypai.es/icons/twilio.svg?v=20260812",
  color: "#F22F46",
  version: "0.0.1",
  category: "Communication",
  callableByAgent: true,

  parameters: [
    {
      name: "credential_id",
      displayName: "Twilio Credentials",
      type: "credentialsSelect",
      credentialType: "twilio",
      required: true,
      description: "Select your Twilio credentials.",
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "send_sms",
      options: [
        { name: "Send SMS", value: "send_sms", description: "Send an SMS or MMS message." },
        { name: "Send WhatsApp", value: "send_whatsapp", description: "Send a WhatsApp message via Twilio." },
        { name: "Make Call", value: "make_call", description: "Make a voice call." },
        { name: "Get Message", value: "get_message", description: "Get details of a sent message by SID." },
        { name: "List Messages", value: "list_messages", description: "List messages with optional filters." },
        { name: "Get Call", value: "get_call", description: "Get details of a call by SID." },
        { name: "List Calls", value: "list_calls", description: "List calls with optional filters." },
      ],
      visibility: "both",
    },

    // ── Send SMS ──
    {
      name: "from",
      displayName: "From Number",
      type: "string",
      required: true,
      description: "Your Twilio phone number (E.164 format: +1234567890).",
      placeholder: "+1234567890",
      displayOptions: { show: { operation: ["send_sms", "send_whatsapp", "make_call"] } },
      visibility: "both",
    },
    {
      name: "to",
      displayName: "To Number",
      type: "string",
      required: true,
      description: "Recipient phone number (E.164 format: +1234567890).",
      placeholder: "+1234567890",
      displayOptions: { show: { operation: ["send_sms", "send_whatsapp", "make_call"] } },
      visibility: "both",
    },
    {
      name: "body",
      displayName: "Message Body",
      type: "string",
      required: false,
      description: "The text content of the message. Not required when using a Content Template.",
      displayOptions: { show: { operation: ["send_sms", "send_whatsapp"] } },
      visibility: "both",
    },
    {
      name: "media_url",
      displayName: "Media URL",
      type: "string",
      required: false,
      description: "URL of media to include (MMS/WhatsApp). Must be publicly accessible.",
      placeholder: "https://example.com/image.jpg",
      displayOptions: { show: { operation: ["send_sms", "send_whatsapp"] } },
      visibility: "both",
    },
    {
      name: "content_sid",
      displayName: "Content Template SID",
      type: "string",
      required: false,
      description: "SID of an approved Content Template (HX...). Required for business-initiated WhatsApp conversations outside the 24h window.",
      placeholder: "HX...",
      displayOptions: { show: { operation: ["send_whatsapp"] } },
      visibility: "both",
    },
    {
      name: "content_variables",
      displayName: "Content Variables",
      type: "json",
      required: false,
      description: 'JSON object with template variable values. E.g.: {"1": "John", "2": "your order #1234"}',
      displayOptions: { show: { operation: ["send_whatsapp"] } },
      visibility: "both",
    },
    {
      name: "status_callback",
      displayName: "Status Callback URL",
      type: "string",
      required: false,
      description: "Webhook URL to receive delivery status updates.",
      placeholder: "https://your-app.com/webhook/twilio-status",
      displayOptions: { show: { operation: ["send_sms", "send_whatsapp", "make_call"] } },
      visibility: "user",
    },
    {
      name: "messaging_service_sid",
      displayName: "Messaging Service SID",
      type: "string",
      required: false,
      description: "Send via a Messaging Service instead of a specific number. Overrides 'From'.",
      placeholder: "MG...",
      displayOptions: { show: { operation: ["send_sms"] } },
      visibility: "user",
    },

    // ── Make Call ──
    {
      name: "twiml",
      displayName: "Message / TwiML",
      type: "string",
      required: true,
      description: "Plain text message to say, or raw TwiML markup for advanced call flows.",
      displayOptions: { show: { operation: ["make_call"] } },
      visibility: "both",
    },
    {
      name: "is_twiml",
      displayName: "Input is TwiML",
      type: "boolean",
      required: false,
      default: false,
      description: "Enable if the message is already valid TwiML. Otherwise it will be wrapped in <Response><Say>...</Say></Response>.",
      displayOptions: { show: { operation: ["make_call"] } },
      visibility: "both",
    },
    {
      name: "call_url",
      displayName: "TwiML URL",
      type: "string",
      required: false,
      description: "URL returning TwiML instructions. If set, overrides the inline TwiML/message.",
      placeholder: "https://your-app.com/twiml",
      displayOptions: { show: { operation: ["make_call"] } },
      visibility: "both",
    },
    {
      name: "timeout",
      displayName: "Timeout (seconds)",
      type: "number",
      required: false,
      default: 30,
      description: "How long to let the phone ring before giving up.",
      displayOptions: { show: { operation: ["make_call"] } },
      visibility: "both",
    },
    {
      name: "record",
      displayName: "Record Call",
      type: "boolean",
      required: false,
      default: false,
      description: "Record the call.",
      displayOptions: { show: { operation: ["make_call"] } },
      visibility: "both",
    },
    {
      name: "machine_detection",
      displayName: "Machine Detection",
      type: "options",
      required: false,
      options: [
        { name: "Disabled", value: "none" },
        { name: "Enable", value: "Enable", description: "Detect answering machines (blocking)." },
        { name: "DetectMessageEnd", value: "DetectMessageEnd", description: "Wait for end of machine greeting." },
      ],
      default: "none",
      description: "Detect if a machine answered the call.",
      displayOptions: { show: { operation: ["make_call"] } },
      visibility: "both",
    },

    // ── Get Message / Get Call ──
    {
      name: "message_sid",
      displayName: "Message SID",
      type: "string",
      required: true,
      description: "The SID of the message to retrieve (SM...).",
      placeholder: "SM...",
      displayOptions: { show: { operation: ["get_message"] } },
      visibility: "both",
    },
    {
      name: "call_sid",
      displayName: "Call SID",
      type: "string",
      required: true,
      description: "The SID of the call to retrieve (CA...).",
      placeholder: "CA...",
      displayOptions: { show: { operation: ["get_call"] } },
      visibility: "both",
    },

    // ── List Messages / List Calls ──
    {
      name: "filter_to",
      displayName: "Filter by To",
      type: "string",
      required: false,
      description: "Filter by recipient phone number.",
      displayOptions: { show: { operation: ["list_messages", "list_calls"] } },
      visibility: "both",
    },
    {
      name: "filter_from",
      displayName: "Filter by From",
      type: "string",
      required: false,
      description: "Filter by sender phone number.",
      displayOptions: { show: { operation: ["list_messages", "list_calls"] } },
      visibility: "both",
    },
    {
      name: "filter_date_sent",
      displayName: "Date Sent",
      type: "string",
      required: false,
      description: "Filter by date (YYYY-MM-DD). Returns messages/calls on this date.",
      placeholder: "2026-01-15",
      displayOptions: { show: { operation: ["list_messages", "list_calls"] } },
      visibility: "both",
    },
    {
      name: "filter_status",
      displayName: "Status",
      type: "options",
      required: false,
      options: [
        { name: "Any", value: "" },
        { name: "Queued", value: "queued" },
        { name: "Sent", value: "sent" },
        { name: "Delivered", value: "delivered" },
        { name: "Failed", value: "failed" },
        { name: "Undelivered", value: "undelivered" },
      ],
      displayOptions: { show: { operation: ["list_messages"] } },
      visibility: "both",
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      required: false,
      default: 20,
      description: "Maximum number of results to return (max 1000).",
      displayOptions: { show: { operation: ["list_messages", "list_calls"] } },
      visibility: "both",
    },
  ],

  credentials: { type: "twilio", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, ...params } = ctx.input;

    const accountSid = ctx.credentials.accountSid;
    const authToken = ctx.credentials.authToken;
    if (!accountSid || !authToken) {
      throw new Error("Twilio Account SID and Auth Token are required. Please check your credentials.");
    }

    switch (operation) {
      // ── Send SMS ──────────────────────────────────────────────
      case "send_sms": {
        const { from, to, body, media_url, status_callback, messaging_service_sid } = params;
        if (!to) throw new Error("'To' phone number is required.");
        if (!body) throw new Error("Message body is required.");

        const form = new URLSearchParams();
        if (messaging_service_sid) {
          form.append("MessagingServiceSid", messaging_service_sid);
        } else {
          if (!from) throw new Error("'From' phone number is required (or set a Messaging Service SID).");
          form.append("From", from);
        }
        form.append("To", to);
        form.append("Body", body);
        if (media_url) form.append("MediaUrl", media_url);
        if (status_callback) form.append("StatusCallback", status_callback);

        return await twilioRequest(accountSid, authToken, "/Messages.json", "POST", form, ctx.abortSignal);
      }

      // ── Send WhatsApp ─────────────────────────────────────────
      case "send_whatsapp": {
        const { from, to, body, media_url, status_callback, content_sid, content_variables } = params;
        if (!from || !to) throw new Error("'From' and 'To' phone numbers are required.");
        if (!body && !content_sid) throw new Error("Message body or Content Template SID is required.");

        const whatsappFrom = from.startsWith("whatsapp:") ? from : `whatsapp:${from}`;
        const whatsappTo = to.startsWith("whatsapp:") ? to : `whatsapp:${to}`;

        const form = new URLSearchParams();
        form.append("From", whatsappFrom);
        form.append("To", whatsappTo);

        if (content_sid) {
          // WhatsApp Content Template (required for business-initiated outside 24h window)
          form.append("ContentSid", content_sid);
          if (content_variables) {
            const vars = typeof content_variables === "string"
              ? content_variables
              : JSON.stringify(content_variables);
            form.append("ContentVariables", vars);
          }
        }
        if (body) form.append("Body", body);
        if (media_url) form.append("MediaUrl", media_url);
        if (status_callback) form.append("StatusCallback", status_callback);

        return await twilioRequest(accountSid, authToken, "/Messages.json", "POST", form, ctx.abortSignal);
      }

      // ── Make Call ──────────────────────────────────────────────
      case "make_call": {
        const {
          from, to, twiml, is_twiml, call_url, status_callback,
          timeout, record, machine_detection,
        } = params;
        if (!from || !to) throw new Error("'From' and 'To' phone numbers are required.");

        const form = new URLSearchParams();
        form.append("From", from);
        form.append("To", to);

        if (call_url) {
          form.append("Url", call_url);
        } else {
          if (!twiml) throw new Error("Message/TwiML or TwiML URL is required.");
          const twimlContent = is_twiml
            ? twiml
            : `<Response><Say>${escapeXml(twiml)}</Say></Response>`;
          form.append("Twiml", twimlContent);
        }

        if (status_callback) form.append("StatusCallback", status_callback);
        if (timeout != null) form.append("Timeout", String(timeout));
        if (record) form.append("Record", "true");
        if (machine_detection && machine_detection !== "none") {
          form.append("MachineDetection", machine_detection);
        }

        return await twilioRequest(accountSid, authToken, "/Calls.json", "POST", form, ctx.abortSignal);
      }

      // ── Get Message ───────────────────────────────────────────
      case "get_message": {
        const { message_sid } = params;
        if (!message_sid) throw new Error("Message SID is required.");
        return await twilioRequest(accountSid, authToken, `/Messages/${message_sid}.json`, "GET", undefined, ctx.abortSignal);
      }

      // ── List Messages ─────────────────────────────────────────
      case "list_messages": {
        const { filter_to, filter_from, filter_date_sent, filter_status, limit } = params;
        const qs = new URLSearchParams();
        if (filter_to) qs.append("To", filter_to);
        if (filter_from) qs.append("From", filter_from);
        if (filter_date_sent) qs.append("DateSent", filter_date_sent);
        if (filter_status) qs.append("Status", filter_status);
        qs.append("PageSize", String(Math.min(limit || 20, 1000)));

        const query = qs.toString();
        const endpoint = `/Messages.json${query ? `?${query}` : ""}`;
        const data = await twilioRequest(accountSid, authToken, endpoint, "GET", undefined, ctx.abortSignal);
        return { messages: data.messages, total: data.messages?.length ?? 0 };
      }

      // ── Get Call ──────────────────────────────────────────────
      case "get_call": {
        const { call_sid } = params;
        if (!call_sid) throw new Error("Call SID is required.");
        return await twilioRequest(accountSid, authToken, `/Calls/${call_sid}.json`, "GET", undefined, ctx.abortSignal);
      }

      // ── List Calls ────────────────────────────────────────────
      case "list_calls": {
        const { filter_to, filter_from, filter_date_sent, limit } = params;
        const qs = new URLSearchParams();
        if (filter_to) qs.append("To", filter_to);
        if (filter_from) qs.append("From", filter_from);
        if (filter_date_sent) qs.append("StartTime", filter_date_sent);
        qs.append("PageSize", String(Math.min(limit || 20, 1000)));

        const query = qs.toString();
        const endpoint = `/Calls.json${query ? `?${query}` : ""}`;
        const data = await twilioRequest(accountSid, authToken, endpoint, "GET", undefined, ctx.abortSignal);
        return { calls: data.calls, total: data.calls?.length ?? 0 };
      }

      default:
        throw new Error(`Unknown Twilio operation: ${operation}`);
    }
  },
});
