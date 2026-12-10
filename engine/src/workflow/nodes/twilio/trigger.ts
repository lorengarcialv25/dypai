import type { NodeExecutionContext } from "../types";
import type { Sql } from "postgres";
import { decryptData } from "../../../core/encryption";

// ─── Helpers ─────────────────────────────────────────────────────

const TWILIO_EVENTS_API = "https://events.twilio.com/v1";

async function resolveCredentials(credentialId: string | undefined, sql: Sql): Promise<{ accountSid: string; authToken: string }> {
  if (!credentialId) throw new Error("Twilio credential is required.");

  const [cred] = await sql`
    SELECT data_encrypted FROM system.credentials
    WHERE id = ${credentialId} AND type = 'twilio'
  `;
  if (!cred) throw new Error("Twilio credential not found.");

  const decrypted = decryptData(cred.data_encrypted);
  const data = typeof decrypted === "string" ? JSON.parse(decrypted) : decrypted;
  return { accountSid: data.accountSid, authToken: data.authToken };
}

function authHeaders(accountSid: string, authToken: string): Record<string, string> {
  return {
    Authorization: `Basic ${btoa(`${accountSid}:${authToken}`)}`,
    "Content-Type": "application/x-www-form-urlencoded",
  };
}

async function eventsApiRequest(
  accountSid: string,
  authToken: string,
  method: string,
  endpoint: string,
  body?: URLSearchParams,
): Promise<any> {
  const response = await fetch(`${TWILIO_EVENTS_API}/${endpoint}`, {
    method,
    headers: authHeaders(accountSid, authToken),
    body: body?.toString(),
  });

  if (method === "DELETE" && (response.status === 204 || response.status === 404)) {
    return { ok: true };
  }

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`Twilio Events API error (${response.status}): ${(data as any)?.message || JSON.stringify(data)}`);
  }
  return data;
}

// ─── Event type mapping ─────────────────────────────────────────

const EVENT_TYPE_MAP: Record<string, string[]> = {
  incoming_message: ["com.twilio.messaging.inbound-message.received"],
  incoming_call: ["com.twilio.voice.insights.call-summary.complete"],
  all: [
    "com.twilio.messaging.inbound-message.received",
    "com.twilio.voice.insights.call-summary.complete",
  ],
};

// ─── Trigger Node ───────────────────────────────────────────────

export const TwilioTriggerNode = {
  type: "twilio_trigger",
  displayName: "Twilio Trigger",
  description: "Triggers the workflow when an SMS, WhatsApp message, or call is received via Twilio.",
  logo_url: "https://static.dypai.es/icons/twilio.svg?v=20260812",
  color: "#F22F46",
  version: "0.0.1",
  category: "Triggers",
  is_trigger: true,
  requires_registration: true,
  credentials: { type: "twilio", required: true },

  parameters: [
    {
      name: "credential_id",
      displayName: "Twilio Credentials",
      type: "credentialsSelect",
      credentialType: "twilio",
      required: true,
      description: "Select your Twilio credentials.",
    },
    {
      name: "event",
      displayName: "Event",
      type: "options",
      required: true,
      default: "incoming_message",
      options: [
        { name: "Incoming Message (SMS/WhatsApp)", value: "incoming_message", description: "Triggered when a new SMS or WhatsApp message is received." },
        { name: "Call Completed", value: "incoming_call", description: "Triggered when a call is completed (with summary data)." },
        { name: "All Events", value: "all", description: "Triggered on both messages and calls." },
      ],
    },
  ],

  /**
   * Called when the workflow is activated.
   * Creates a Twilio Event Sink (webhook) and Subscription pointing to the DYPAI webhook URL.
   */
  activate: async (input: any, context: { webhookUrl: string }, sql: Sql) => {
    const { credential_id, event = "incoming_message" } = input;
    const { accountSid, authToken } = await resolveCredentials(credential_id, sql);

    const eventTypes = EVENT_TYPE_MAP[event] || EVENT_TYPE_MAP.incoming_message;

    // 1. Create a Sink (webhook destination)
    const sinkForm = new URLSearchParams();
    sinkForm.append("Description", "DYPAI Twilio Trigger");
    sinkForm.append("SinkConfiguration", JSON.stringify({ destination: context.webhookUrl, method: "POST" }));
    sinkForm.append("SinkType", "webhook");

    const sink = await eventsApiRequest(accountSid, authToken, "POST", "Sinks", sinkForm);

    // 2. Create a Subscription with the first event type
    const subForm = new URLSearchParams();
    subForm.append("Description", "DYPAI Twilio Trigger Subscription");
    subForm.append("SinkSid", sink.sid);
    subForm.append("Types", JSON.stringify(eventTypes.map(t => ({ type: t }))));

    const subscription = await eventsApiRequest(accountSid, authToken, "POST", "Subscriptions", subForm);

    return {
      sink_sid: sink.sid,
      subscription_sid: subscription.sid,
      events: eventTypes,
    };
  },

  /**
   * Called when the workflow is deactivated.
   * Cleans up the Twilio Sink and Subscription.
   */
  deactivate: async (input: any, sql: Sql) => {
    const { credential_id } = input;

    let accountSid: string;
    let authToken: string;
    try {
      const creds = await resolveCredentials(credential_id, sql);
      accountSid = creds.accountSid;
      authToken = creds.authToken;
    } catch {
      return; // Can't clean up without credentials
    }

    // Find and delete sinks created by DYPAI
    try {
      const sinks = await eventsApiRequest(accountSid, authToken, "GET", "Sinks");
      for (const sink of sinks.sinks || []) {
        if (sink.description === "DYPAI Twilio Trigger") {
          // Delete subscriptions for this sink first
          try {
            const subs = await eventsApiRequest(accountSid, authToken, "GET", "Subscriptions");
            for (const sub of subs.subscriptions || []) {
              if (sub.sink_sid === sink.sid) {
                await eventsApiRequest(accountSid, authToken, "DELETE", `Subscriptions/${sub.sid}`);
              }
            }
          } catch { /* best effort */ }

          await eventsApiRequest(accountSid, authToken, "DELETE", `Sinks/${sink.sid}`);
        }
      }
    } catch { /* best effort cleanup */ }
  },

  /**
   * Processes the incoming webhook data from Twilio Events API.
   */
  run: async (ctx: NodeExecutionContext) => {
    const webhookData = ctx.context.initialData;

    // Twilio Events API sends structured event data
    // Normalize it for easier use in workflows
    const data = webhookData as any;

    return {
      success: true,
      output: {
        ...data,
        // Convenience fields if available
        message_sid: data?.data?.messageSid || data?.MessageSid,
        from: data?.data?.from || data?.From,
        to: data?.data?.to || data?.To,
        body: data?.data?.body || data?.Body,
        direction: data?.data?.direction || data?.Direction,
        status: data?.data?.status || data?.Status,
        is_whatsapp: (data?.data?.from || data?.From || "").includes("whatsapp:"),
      },
    };
  },
};
