import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";

// ─── Credentials ─────────────────────────────────────────────────

export const WhatsAppCredentials = defineCredentials({
  name: "whatsapp",
  display_name: "WhatsApp Business API",
  description: "Meta WhatsApp Business API credentials.",
  logo_url: "https://static.dypai.es/icons/whatsapp-icon.svg",
  schema_json: {
    properties: [
      {
        name: "accessToken",
        displayName: "Access Token",
        type: "string",
        required: true,
        description: "Permanent or temporary access token from Meta Business.",
      },
      {
        name: "phoneNumberId",
        displayName: "Phone Number ID",
        type: "string",
        required: true,
        description: "WhatsApp Business phone number ID.",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

const API_VERSION = "v25.0";
const BASE_URL = `https://graph.facebook.com/${API_VERSION}`;

function sanitizePhone(phone: string): string {
  return phone.replace(/[\s\-\(\)\+]/g, "");
}

// ─── Node Definition ─────────────────────────────────────────────

export const WhatsAppNode = defineNode({
  type: "whatsapp",
  displayName: "WhatsApp",
  description: "Integración nativa con la API de WhatsApp Business (Meta) para el envío de mensajes y multimedia.",
  icon: "https://static.dypai.es/icons/whatsapp-icon.svg",
  logo_url: "https://static.dypai.es/icons/whatsapp-icon.svg",
  color: "#25D366",
  version: "0.0.1",
  category: "Communication",

  parameters: [
    {
      name: "credential_id",
      displayName: "WhatsApp Credentials",
      type: "credentialsSelect",
      credentialType: "whatsapp",
      required: true,
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "send_text",
      options: [
        { name: "Send Text", value: "send_text", description: "Send a text message." },
        { name: "Send Template", value: "send_template", description: "Send a pre-approved template message." },
        { name: "Send Image", value: "send_image", description: "Send an image message." },
        { name: "Send Document", value: "send_document", description: "Send a document/file." },
        { name: "Send Video", value: "send_video", description: "Send a video." },
        { name: "Send Location", value: "send_location", description: "Send a geographic location." },
        { name: "Send Contacts", value: "send_contacts", description: "Send contact information." },
      ],
      visibility: "both",
    },

    // ── Common ──
    {
      name: "to",
      displayName: "Recipient Phone Number",
      type: "string",
      required: true,
      placeholder: "+34612345678",
      description: "Recipient phone number with country code.",
      visibility: "both",
    },

    // ── Text ──
    {
      name: "text_body",
      displayName: "Message",
      type: "string",
      required: true,
      typeOptions: { rows: 4 },
      description: "Text message content (max 4096 chars).",
      displayOptions: { show: { operation: ["send_text"] } },
      visibility: "both",
    },
    {
      name: "preview_url",
      displayName: "Preview URL",
      type: "boolean",
      default: false,
      description: "Show link preview in message.",
      displayOptions: { show: { operation: ["send_text"] } },
      visibility: "both",
    },

    // ── Template ──
    {
      name: "template_name",
      displayName: "Template Name",
      type: "string",
      required: true,
      placeholder: "hello_world",
      displayOptions: { show: { operation: ["send_template"] } },
      visibility: "both",
    },
    {
      name: "template_language",
      displayName: "Language Code",
      type: "string",
      default: "en_US",
      placeholder: "es_ES",
      displayOptions: { show: { operation: ["send_template"] } },
      visibility: "both",
    },
    {
      name: "template_components",
      displayName: "Template Components",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description: "Template components (header, body, button parameters).",
      displayOptions: { show: { operation: ["send_template"] } },
      visibility: "both",
    },

    // ── Media (Image, Document, Video) ──
    {
      name: "media_url",
      displayName: "Media URL",
      type: "string",
      required: true,
      placeholder: "https://example.com/image.jpg",
      description: "Public URL of the media file.",
      displayOptions: { show: { operation: ["send_image", "send_document", "send_video"] } },
      visibility: "both",
    },
    {
      name: "media_caption",
      displayName: "Caption",
      type: "string",
      typeOptions: { rows: 2 },
      displayOptions: { show: { operation: ["send_image", "send_document", "send_video"] } },
      visibility: "both",
    },
    {
      name: "document_filename",
      displayName: "Filename",
      type: "string",
      placeholder: "report.pdf",
      displayOptions: { show: { operation: ["send_document"] } },
      visibility: "both",
    },

    // ── Location ──
    {
      name: "latitude",
      displayName: "Latitude",
      type: "number",
      required: true,
      displayOptions: { show: { operation: ["send_location"] } },
      visibility: "both",
    },
    {
      name: "longitude",
      displayName: "Longitude",
      type: "number",
      required: true,
      displayOptions: { show: { operation: ["send_location"] } },
      visibility: "both",
    },
    {
      name: "location_name",
      displayName: "Location Name",
      type: "string",
      displayOptions: { show: { operation: ["send_location"] } },
      visibility: "both",
    },
    {
      name: "location_address",
      displayName: "Address",
      type: "string",
      displayOptions: { show: { operation: ["send_location"] } },
      visibility: "both",
    },

    // ── Contacts ──
    {
      name: "contacts",
      displayName: "Contacts",
      type: "json",
      typeOptions: { widget: "json_editor" },
      required: true,
      description: "Array of contact objects with name, phones, emails.",
      displayOptions: { show: { operation: ["send_contacts"] } },
      visibility: "both",
    },
  ],

  credentials: { type: "whatsapp", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, to, ...params } = ctx.input;
    const accessToken = ctx.credentials?.accessToken;
    const phoneNumberId = ctx.credentials?.phoneNumberId;

    if (!accessToken) throw new Error("WhatsApp access token is required. Please select valid credentials.");
    if (!phoneNumberId) throw new Error("WhatsApp phone number ID is required in credentials.");
    if (!to) throw new Error("Recipient phone number is required.");

    const recipient = sanitizePhone(to);
    const url = `${BASE_URL}/${phoneNumberId}/messages`;
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };

    let body: Record<string, any> = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipient,
    };

    switch (operation) {
      case "send_text":
        body.type = "text";
        body.text = {
          preview_url: params.preview_url || false,
          body: params.text_body,
        };
        break;

      case "send_template":
        body.type = "template";
        body.template = {
          name: params.template_name,
          language: { code: params.template_language || "en_US" },
        };
        if (params.template_components) {
          const components = typeof params.template_components === "string"
            ? JSON.parse(params.template_components)
            : params.template_components;
          if (Array.isArray(components) && components.length > 0) {
            body.template.components = components;
          }
        }
        break;

      case "send_image":
        body.type = "image";
        body.image = { link: params.media_url };
        if (params.media_caption) body.image.caption = params.media_caption;
        break;

      case "send_document":
        body.type = "document";
        body.document = { link: params.media_url };
        if (params.media_caption) body.document.caption = params.media_caption;
        if (params.document_filename) body.document.filename = params.document_filename;
        break;

      case "send_video":
        body.type = "video";
        body.video = { link: params.media_url };
        if (params.media_caption) body.video.caption = params.media_caption;
        break;

      case "send_location":
        body.type = "location";
        body.location = {
          latitude: params.latitude,
          longitude: params.longitude,
        };
        if (params.location_name) body.location.name = params.location_name;
        if (params.location_address) body.location.address = params.location_address;
        break;

      case "send_contacts": {
        body.type = "contacts";
        const contacts = typeof params.contacts === "string"
          ? JSON.parse(params.contacts)
          : params.contacts;
        body.contacts = Array.isArray(contacts) ? contacts : [contacts];
        break;
      }

      default:
        throw new Error(`Unknown WhatsApp operation: ${operation}`);
    }

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    const data = (await response.json()) as any;

    if (!response.ok || data.error) {
      const errorMsg = data.error?.message || data.error?.error_data?.details || JSON.stringify(data);
      throw new Error(`WhatsApp API error (${response.status}): ${errorMsg}`);
    }

    return {
      message_id: data.messages?.[0]?.id,
      status: data.messages?.[0]?.message_status || "sent",
      contacts: data.contacts,
      raw: data,
    };
  },
});
