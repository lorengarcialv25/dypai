import type { DypaiNodeDefinition, NodeExecutionContext } from "../types";

type MetaWhatsAppMessage = {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  image?: Record<string, unknown>;
  document?: Record<string, unknown>;
  audio?: Record<string, unknown>;
  video?: Record<string, unknown>;
  location?: Record<string, unknown>;
  contacts?: unknown[];
  interactive?: Record<string, unknown>;
  button?: Record<string, unknown>;
};

function firstChange(payload: any): any {
  const entry = Array.isArray(payload?.entry) ? payload.entry[0] : undefined;
  const change = Array.isArray(entry?.changes) ? entry.changes[0] : undefined;
  return change?.value || payload?.value || payload;
}

function messageText(message: MetaWhatsAppMessage | undefined): string | undefined {
  if (!message) return undefined;
  if (message.type === "text") return message.text?.body;
  if (message.button && typeof message.button === "object") {
    const text = (message.button as any).text;
    if (typeof text === "string") return text;
  }
  if (message.interactive && typeof message.interactive === "object") {
    const interactive = message.interactive as any;
    return interactive?.button_reply?.title || interactive?.list_reply?.title;
  }
  return undefined;
}

export const WhatsAppTriggerNode: DypaiNodeDefinition = {
  type: "whatsapp_trigger",
  displayName: "WhatsApp Trigger",
  description: "Triggers the workflow when a Meta WhatsApp Cloud API webhook message is received.",
  icon: "https://static.dypai.es/icons/whatsapp-icon.svg",
  logo_url: "https://static.dypai.es/icons/whatsapp-icon.svg",
  color: "#25D366",
  version: "0.0.1",
  category: "Triggers",
  is_trigger: true,
  // MVP: the user configures the Meta callback URL manually. Later Embedded
  // Signup will register/subcribe WABAs automatically.
  requires_registration: false,
  parameters: [
    {
      name: "credential",
      displayName: "Meta App Secret",
      type: "string",
      required: true,
      description:
        "Name of the project secret holding your Meta app's App Secret (App settings › Basic). " +
        "Every delivery's X-Hub-Signature-256 is checked against it; unsigned requests are rejected.",
    },
  ],

  activate: async () => ({
    ok: true,
    mode: "manual_meta_webhook",
    note:
      "Configure this webhook URL in Meta Developers, use the DYPAI webhook secret as Verify Token, " +
      "and save the Meta App Secret as the project secret named in the trigger.",
  }),

  deactivate: async () => undefined,

  run: async (ctx: NodeExecutionContext) => {
    const payload = ctx.context.initialData as any;
    const value = firstChange(payload);
    const messages = Array.isArray(value?.messages) ? value.messages as MetaWhatsAppMessage[] : [];
    const statuses = Array.isArray(value?.statuses) ? value.statuses : [];
    const contacts = Array.isArray(value?.contacts) ? value.contacts : [];
    const message = messages[0];
    const status = statuses[0];
    const metadata = value?.metadata || {};
    const text = messageText(message);

    return {
      success: true,
      output: {
        channel: "whatsapp",
        provider: "meta",
        event_type: message ? "message" : status ? "status" : "unknown",
        phone_number_id: metadata.phone_number_id,
        display_phone_number: metadata.display_phone_number,
        contacts,
        messages,
        statuses,
        message,
        status,
        message_id: message?.id || status?.id,
        from: message?.from || status?.recipient_id,
        to: metadata.display_phone_number,
        timestamp: message?.timestamp || status?.timestamp,
        type: message?.type || status?.status,
        text,
        body: text,
        media:
          message?.image || message?.document || message?.audio || message?.video || undefined,
        location: message?.location,
        raw: payload,
      },
    };
  },
};
