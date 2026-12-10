import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// The connector runtime handles transport (auth, retry, timeout, SSRF host
// guard). isError reproduces Calendly's error format/detail extraction and
// mapResponse preserves the 204 -> { ok: true } behavior.
const CALENDLY_SPEC: ConnectorSpec = {
  name: "Calendly",
  baseUrl: "https://api.calendly.com",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    let detail: any = res.body;
    if (res.body && typeof res.body === "object") {
      detail = res.body.message || res.body.title || JSON.stringify(res.body);
    }
    return `Calendly API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 ? { ok: true } : body),
};

async function calendlyApi(
  token: string,
  method: string,
  path: string,
  body?: any,
  params?: Record<string, string>,
): Promise<any> {
  return callConnector(CALENDLY_SPEC, { method, path, body, query: params }, { token });
}

// ─── Node Definition ─────────────────────────────────────────────

export const CalendlyNode = defineNode({
  type: "calendly",
  displayName: "Calendly",
  description: "Manage scheduled events, invitees, and event types in Calendly.",
  icon: "https://static.dypai.es/icons/calendly.svg",
  logo_url: "https://static.dypai.es/icons/calendly.svg",
  color: "#006BFF",
  version: "1.0.0",
  category: "Productivity",
  callableByAgent: true,

  credentials: { type: "calendly", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Event", value: "event" },
        { name: "Event Type", value: "event_type" },
        { name: "Invitee", value: "invitee" },
        { name: "User", value: "user" },
        { name: "Scheduling Link", value: "scheduling_link" },
      ],
      default: "event",
      required: true,
    },
    // ── Event operations ─────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get", value: "get_event" },
        { name: "Get Many", value: "get_events" },
        { name: "Cancel", value: "cancel_event" },
      ],
      default: "get_events",
      required: true,
      displayOptions: { show: { resource: ["event"] } },
    },
    // ── Event Type operations ────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get", value: "get_event_type" },
        { name: "Get Many", value: "get_event_types" },
      ],
      default: "get_event_types",
      required: true,
      displayOptions: { show: { resource: ["event_type"] } },
    },
    // ── Invitee operations ───────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get", value: "get_invitee" },
        { name: "Get Many", value: "get_invitees" },
      ],
      default: "get_invitees",
      required: true,
      displayOptions: { show: { resource: ["invitee"] } },
    },
    // ── User operations ──────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Me", value: "get_me" },
        { name: "Get Availability", value: "get_availability" },
      ],
      default: "get_me",
      required: true,
      displayOptions: { show: { resource: ["user"] } },
    },
    // ── Scheduling Link operations ───────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [{ name: "Create", value: "create_scheduling_link" }],
      default: "create_scheduling_link",
      required: true,
      displayOptions: { show: { resource: ["scheduling_link"] } },
    },
    // ── Params ───────────────────────────────────────────
    {
      name: "event_uuid",
      displayName: "Event UUID",
      type: "string",
      required: true,
      description: "Calendly event UUID.",
      displayOptions: { show: { operation: ["get_event", "cancel_event", "get_invitees"] } },
    },
    {
      name: "event_type_uuid",
      displayName: "Event Type UUID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_event_type", "create_scheduling_link"] } },
    },
    {
      name: "invitee_uuid",
      displayName: "Invitee UUID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_invitee"] } },
    },
    {
      name: "cancel_reason",
      displayName: "Cancel Reason",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["cancel_event"] } },
    },
    {
      name: "status",
      displayName: "Status",
      type: "options",
      options: [
        { name: "Active", value: "active" },
        { name: "Canceled", value: "canceled" },
      ],
      default: "active",
      required: false,
      displayOptions: { show: { operation: ["get_events"] } },
    },
    {
      name: "min_start_time",
      displayName: "Min Start Time",
      type: "string",
      required: false,
      description: "ISO 8601 datetime (e.g. 2026-04-01T00:00:00Z).",
      displayOptions: { show: { operation: ["get_events"] } },
    },
    {
      name: "max_start_time",
      displayName: "Max Start Time",
      type: "string",
      required: false,
      description: "ISO 8601 datetime.",
      displayOptions: { show: { operation: ["get_events"] } },
    },
    {
      name: "max_booking_time",
      displayName: "Max Booking Time",
      type: "number",
      required: false,
      description: "Max future days for the scheduling link.",
      displayOptions: { show: { operation: ["create_scheduling_link"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 20,
      displayOptions: { show: { operation: ["get_events", "get_event_types", "get_invitees"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation } = ctx.input;
    const token = ctx.credentials.token || ctx.credentials.apiKey || "";

    // Get current user URI (needed for most list endpoints)
    const getUserUri = async (): Promise<string> => {
      const me = await calendlyApi(token, "GET", "/users/me");
      return me.resource.uri;
    };

    switch (operation) {
      // ── Events ───────────────────────────────────────────
      case "get_event":
        return calendlyApi(token, "GET", `/scheduled_events/${ctx.input.event_uuid}`);

      case "get_events": {
        const userUri = await getUserUri();
        const params: Record<string, string> = {
          user: userUri,
          count: String(ctx.input.limit || 20),
        };
        if (ctx.input.status) params.status = ctx.input.status;
        if (ctx.input.min_start_time) params.min_start_time = ctx.input.min_start_time;
        if (ctx.input.max_start_time) params.max_start_time = ctx.input.max_start_time;
        return calendlyApi(token, "GET", "/scheduled_events", undefined, params);
      }

      case "cancel_event": {
        const body: any = {};
        if (ctx.input.cancel_reason) body.reason = ctx.input.cancel_reason;
        return calendlyApi(token, "POST", `/scheduled_events/${ctx.input.event_uuid}/cancellation`, body);
      }

      // ── Event Types ──────────────────────────────────────
      case "get_event_type":
        return calendlyApi(token, "GET", `/event_types/${ctx.input.event_type_uuid}`);

      case "get_event_types": {
        const userUri = await getUserUri();
        return calendlyApi(token, "GET", "/event_types", undefined, {
          user: userUri,
          count: String(ctx.input.limit || 20),
        });
      }

      // ── Invitees ─────────────────────────────────────────
      case "get_invitee":
        return calendlyApi(token, "GET", `/scheduled_events/${ctx.input.event_uuid}/invitees/${ctx.input.invitee_uuid}`);

      case "get_invitees":
        return calendlyApi(token, "GET", `/scheduled_events/${ctx.input.event_uuid}/invitees`, undefined, {
          count: String(ctx.input.limit || 20),
        });

      // ── User ─────────────────────────────────────────────
      case "get_me":
        return calendlyApi(token, "GET", "/users/me");

      case "get_availability": {
        const userUri = await getUserUri();
        return calendlyApi(token, "GET", "/user_availability_schedules", undefined, { user: userUri });
      }

      // ── Scheduling Link ──────────────────────────────────
      case "create_scheduling_link": {
        const body: any = {
          owner: `https://api.calendly.com/event_types/${ctx.input.event_type_uuid}`,
          owner_type: "EventType",
        };
        if (ctx.input.max_booking_time) body.max_event_count = 1;
        return calendlyApi(token, "POST", "/scheduling_links", body);
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Invalid Calendly token. Check your credentials.";
    if (msg.includes("403")) return "Calendly token lacks permissions.";
    if (msg.includes("404")) return "Resource not found. Check the UUID.";
    return msg;
  },
});
