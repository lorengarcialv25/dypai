import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getGoogleAccessToken, googleApiErrorMessage } from "../_shared/google-auth";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

const SCOPES = ["https://www.googleapis.com/auth/calendar"];

// ─── Credentials ─────────────────────────────────────────────────

export const GoogleCalendarCredentials = defineCredentials({
  name: "google_calendar",
  display_name: "Google Calendar",
  description: "Connect your Google account to read and manage calendar events.",
  icon: "lucide:calendar",
  logo_url: "https://static.dypai.es/icons/google-calendar.png?v=20260812",
  auth_method: "both",
  oauth2_config: {
    client_mode: "platform",
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    scopes: SCOPES,
    auth_query_params: { access_type: "offline", prompt: "consent" },
  },
  schema_json: {
    // Only the manual (Service Account) fields. OAuth2 tokens are filled in by
    // the OAuth flow and stored in the encrypted credential blob.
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

const CALENDAR_SPEC: ConnectorSpec = {
  name: "Google Calendar",
  baseUrl: "https://www.googleapis.com/calendar/v3",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => (res.ok ? null : googleApiErrorMessage("Google Calendar", res.status, res.body)),
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

async function calendarApi(
  token: string,
  method: string,
  path: string,
  body?: any,
  query?: Record<string, any>,
): Promise<any> {
  return callConnector(CALENDAR_SPEC, { method, path, body, query }, { token });
}

/**
 * Calendar IDs are email-like ("me@gmail.com") or contain "#" for holiday
 * calendars, so they must be percent-encoded exactly once before going into
 * the path. Already-encoded values are left alone.
 */
function encodeCalendarId(id: string): string {
  const raw = /%[0-9A-Fa-f]{2}/.test(id) ? decodeURIComponent(id) : id;
  return encodeURIComponent(raw);
}

/** Accepts ISO 8601 or anything Date can parse; returns a UTC ISO string. */
function toIso(value: any, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`'${field}' is not a valid date: ${value}`);
  return d.toISOString();
}

/** "YYYY-MM-DD" for all-day events. */
function toDateOnly(value: any, field: string): string | undefined {
  const iso = toIso(value, field);
  return iso ? iso.slice(0, 10) : undefined;
}

/** "a@b.com, c@d.com" or ["a@b.com"] → [{ email }]. */
function toAttendees(value: any): { email: string }[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const out = raw.map((v) => String(v).trim()).filter(Boolean).map((email) => ({ email }));
  return out.length ? out : undefined;
}

function compact<T extends Record<string, any>>(obj: T): Partial<T> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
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

export const GoogleCalendarNode = defineNode({
  type: "google_calendar",
  displayName: "Google Calendar",
  description: "Create, read and manage Google Calendar events, and check availability.",
  icon: "https://static.dypai.es/icons/google-calendar.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-calendar.png?v=20260812",
  color: "#4285F4",
  version: "1.0.0",
  category: "Productivity",
  callableByAgent: true,

  credentials: { type: "google_calendar", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Event", value: "event" },
        { name: "Calendar", value: "calendar" },
      ],
      default: "event",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "event_create" },
        { name: "Get", value: "event_get" },
        { name: "Get Many", value: "event_get_many" },
        { name: "Update", value: "event_update" },
        { name: "Delete", value: "event_delete" },
        { name: "Quick Add", value: "event_quick_add" },
      ],
      default: "event_create",
      required: true,
      displayOptions: { show: { resource: ["event"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Many", value: "calendar_get_many" },
        { name: "Get Availability", value: "calendar_availability" },
        { name: "Get Colors", value: "calendar_get_colors" },
      ],
      default: "calendar_get_many",
      required: true,
      displayOptions: { show: { resource: ["calendar"] } },
    },

    {
      name: "calendar_id",
      displayName: "Calendar",
      type: "string",
      default: "primary",
      required: true,
      description: 'Calendar ID, or "primary" for the account\'s main calendar. List them with resource=Calendar, operation=Get Many.',
      displayOptions: {
        show: {
          operation: [
            "event_create",
            "event_get",
            "event_get_many",
            "event_update",
            "event_delete",
            "event_quick_add",
            "calendar_availability",
          ],
        },
      },
    },
    {
      name: "event_id",
      displayName: "Event ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["event_get", "event_update", "event_delete"] } },
    },

    // ── Event fields ─────────────────────────────────────
    {
      name: "summary",
      displayName: "Title",
      type: "string",
      required: false,
      description: "Event title (Google calls it `summary`).",
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
    {
      name: "start",
      displayName: "Start",
      type: "string",
      required: true,
      description: "ISO 8601 datetime (e.g. 2026-08-10T09:00:00Z).",
      displayOptions: { show: { operation: ["event_create"] } },
    },
    {
      name: "end",
      displayName: "End",
      type: "string",
      required: true,
      description: "ISO 8601 datetime.",
      displayOptions: { show: { operation: ["event_create"] } },
    },
    {
      name: "start",
      displayName: "Start",
      type: "string",
      required: false,
      description: "ISO 8601 datetime. Leave empty to keep the current one.",
      displayOptions: { show: { operation: ["event_update"] } },
    },
    {
      name: "end",
      displayName: "End",
      type: "string",
      required: false,
      description: "ISO 8601 datetime. Leave empty to keep the current one.",
      displayOptions: { show: { operation: ["event_update"] } },
    },
    {
      name: "all_day",
      displayName: "All Day",
      type: "boolean",
      default: false,
      description: "Send dates as day-only instead of datetimes.",
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
    {
      name: "timezone",
      displayName: "Timezone",
      type: "string",
      required: false,
      placeholder: "Europe/Madrid",
      description: "IANA timezone. Defaults to the calendar's own timezone.",
      displayOptions: { show: { operation: ["event_create", "event_update", "calendar_availability"] } },
    },
    {
      name: "description",
      displayName: "Description",
      type: "string",
      required: false,
      typeOptions: { rows: 3 },
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
    {
      name: "location",
      displayName: "Location",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
    {
      name: "attendees",
      displayName: "Attendees",
      type: "string",
      required: false,
      description: "Comma-separated email addresses.",
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
    {
      name: "send_updates",
      displayName: "Send Invitations",
      type: "options",
      options: [
        { name: "To All Guests", value: "all" },
        { name: "To External Guests Only", value: "externalOnly" },
        { name: "To Nobody", value: "none" },
      ],
      default: "none",
      displayOptions: { show: { operation: ["event_create", "event_update", "event_delete"] } },
    },
    {
      name: "visibility",
      displayName: "Visibility",
      type: "options",
      options: [
        { name: "Default", value: "default" },
        { name: "Public", value: "public" },
        { name: "Private", value: "private" },
      ],
      required: false,
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
    {
      name: "create_meet_link",
      displayName: "Add Google Meet Link",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["event_create"] } },
    },
    {
      name: "recurrence",
      displayName: "Recurrence (RRULE)",
      type: "string",
      required: false,
      placeholder: "RRULE:FREQ=WEEKLY;COUNT=10",
      description: "One RFC 5545 recurrence rule.",
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
    {
      name: "text",
      displayName: "Text",
      type: "string",
      required: true,
      placeholder: "Lunch with Ana tomorrow at 1pm",
      description: "Natural-language description; Google parses it into an event.",
      displayOptions: { show: { operation: ["event_quick_add"] } },
    },

    // ── Listing / availability ───────────────────────────
    {
      name: "time_min",
      displayName: "From",
      type: "string",
      required: false,
      description: "ISO 8601 datetime. Only events ending after this.",
      displayOptions: { show: { operation: ["event_get_many"] } },
    },
    {
      name: "time_max",
      displayName: "To",
      type: "string",
      required: false,
      description: "ISO 8601 datetime. Only events starting before this.",
      displayOptions: { show: { operation: ["event_get_many"] } },
    },
    {
      name: "time_min",
      displayName: "From",
      type: "string",
      required: true,
      description: "ISO 8601 datetime.",
      displayOptions: { show: { operation: ["calendar_availability"] } },
    },
    {
      name: "time_max",
      displayName: "To",
      type: "string",
      required: true,
      description: "ISO 8601 datetime.",
      displayOptions: { show: { operation: ["calendar_availability"] } },
    },
    {
      name: "query",
      displayName: "Search",
      type: "string",
      required: false,
      description: "Free-text search across event fields.",
      displayOptions: { show: { operation: ["event_get_many"] } },
    },
    {
      name: "single_events",
      displayName: "Expand Recurring Events",
      type: "boolean",
      default: true,
      description: "Return each occurrence separately instead of the recurring master event.",
      displayOptions: { show: { operation: ["event_get_many"] } },
    },
    {
      name: "order_by",
      displayName: "Order By",
      type: "options",
      options: [
        { name: "Start Time", value: "startTime" },
        { name: "Last Updated", value: "updated" },
      ],
      default: "startTime",
      description: "Start Time requires Expand Recurring Events to be on.",
      displayOptions: { show: { operation: ["event_get_many"] } },
    },
    {
      name: "availability_format",
      displayName: "Output",
      type: "options",
      options: [
        { name: "Available (true/false)", value: "availability" },
        { name: "Busy Slots", value: "busy_slots" },
        { name: "Raw Response", value: "raw" },
      ],
      default: "availability",
      displayOptions: { show: { operation: ["calendar_availability"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["event_get_many", "calendar_get_many"] } },
    },
    {
      name: "additional_fields",
      displayName: "Additional Fields",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Raw JSON merged into the event body. Escape hatch for fields not exposed above.",
      displayOptions: { show: { operation: ["event_create", "event_update"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = await getGoogleAccessToken(ctx.credentials, SCOPES);

    // Shared event body for create/update. All-day events use `date`;
    // timed events use `dateTime` + an optional timeZone.
    const eventBody = (): Record<string, any> => {
      const tz = i.timezone || undefined;
      const body: Record<string, any> = compact({
        summary: i.summary,
        description: i.description,
        location: i.location,
        visibility: i.visibility,
        attendees: toAttendees(i.attendees),
        recurrence: i.recurrence ? [i.recurrence] : undefined,
      });
      if (i.start) {
        body.start = i.all_day
          ? { date: toDateOnly(i.start, "start") }
          : compact({ dateTime: toIso(i.start, "start"), timeZone: tz });
      }
      if (i.end) {
        body.end = i.all_day
          ? { date: toDateOnly(i.end, "end") }
          : compact({ dateTime: toIso(i.end, "end"), timeZone: tz });
      }
      const extras = parseJson(i.additional_fields, "additional_fields");
      return extras && typeof extras === "object" ? { ...body, ...extras } : body;
    };

    const cal = () => encodeCalendarId(i.calendar_id || "primary");

    switch (operation) {
      // ── Events ───────────────────────────────────────────
      case "event_create": {
        const body = eventBody();
        const query: Record<string, any> = compact({
          sendUpdates: i.send_updates && i.send_updates !== "none" ? i.send_updates : undefined,
        });
        if (i.create_meet_link) {
          // conferenceDataVersion=1 is required or Google silently drops the request.
          body.conferenceData = {
            createRequest: {
              // Deterministic per event so a retry doesn't create a second meeting.
              requestId: `dypai-${ctx.step?.id ?? "meet"}-${body.start?.dateTime ?? body.start?.date ?? ""}`,
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          };
          query.conferenceDataVersion = 1;
        }
        return calendarApi(token, "POST", `/calendars/${cal()}/events`, body, query);
      }

      case "event_get":
        return calendarApi(token, "GET", `/calendars/${cal()}/events/${encodeURIComponent(i.event_id)}`);

      case "event_get_many": {
        const query = compact({
          timeMin: toIso(i.time_min, "time_min"),
          timeMax: toIso(i.time_max, "time_max"),
          q: i.query || undefined,
          singleEvents: i.single_events === false ? false : true,
          // Google rejects orderBy=startTime unless singleEvents is true.
          orderBy: i.single_events === false && i.order_by === "startTime" ? undefined : i.order_by,
          maxResults: limit || 50,
        });
        const res = await calendarApi(token, "GET", `/calendars/${cal()}/events`, undefined, query);
        const items = Array.isArray(res.items) ? res.items : [];
        return { events: items, total: items.length, next_page_token: res.nextPageToken };
      }

      case "event_update": {
        const query = compact({
          sendUpdates: i.send_updates && i.send_updates !== "none" ? i.send_updates : undefined,
        });
        // PATCH so unspecified fields keep their current values.
        return calendarApi(
          token,
          "PATCH",
          `/calendars/${cal()}/events/${encodeURIComponent(i.event_id)}`,
          eventBody(),
          query,
        );
      }

      case "event_delete": {
        const query = compact({
          sendUpdates: i.send_updates && i.send_updates !== "none" ? i.send_updates : undefined,
        });
        await calendarApi(
          token,
          "DELETE",
          `/calendars/${cal()}/events/${encodeURIComponent(i.event_id)}`,
          undefined,
          query,
        );
        return { ok: true, id: i.event_id };
      }

      case "event_quick_add":
        return calendarApi(token, "POST", `/calendars/${cal()}/events/quickAdd`, undefined, {
          text: i.text,
        });

      // ── Calendars ────────────────────────────────────────
      case "calendar_get_many": {
        const res = await calendarApi(token, "GET", "/users/me/calendarList", undefined, {
          maxResults: limit || 50,
        });
        const items = Array.isArray(res.items) ? res.items : [];
        return { calendars: items, total: items.length };
      }

      case "calendar_get_colors":
        return calendarApi(token, "GET", "/colors");

      case "calendar_availability": {
        const calendarId = i.calendar_id || "primary";
        const res = await calendarApi(token, "POST", "/freeBusy", compact({
          timeMin: toIso(i.time_min, "time_min"),
          timeMax: toIso(i.time_max, "time_max"),
          timeZone: i.timezone || undefined,
          items: [{ id: calendarId }],
        }));

        // freeBusy reports per-calendar errors inside a 200 response.
        const entry = res.calendars?.[calendarId];
        if (entry?.errors?.length) {
          throw new Error(
            `Google Calendar freeBusy error for '${calendarId}': ${entry.errors.map((e: any) => e.reason).join(", ")}`,
          );
        }
        const busy = entry?.busy ?? [];
        if (i.availability_format === "busy_slots") return { busy_slots: busy, total: busy.length };
        if (i.availability_format === "raw") return res;
        return { available: busy.length === 0, busy_slots: busy };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "event_update") {
      const touches = ["summary", "start", "end", "description", "location", "attendees",
        "visibility", "recurrence", "additional_fields"];
      if (!touches.some((k) => params[k] !== undefined && params[k] !== "")) {
        issues.push({
          error: "parameter_missing",
          detail: "event_update needs at least one field to change (title, start/end, description, location, attendees…).",
        });
      }
    }

    if (params.operation === "event_create" && params.start && params.end) {
      const s = Date.parse(params.start), e = Date.parse(params.end);
      if (!Number.isNaN(s) && !Number.isNaN(e) && e < s) {
        issues.push({ error: "invalid_parameter", detail: "'end' must be at or after 'start'." });
      }
    }

    if (params.operation === "calendar_availability" && params.time_min && params.time_max) {
      const s = Date.parse(params.time_min), e = Date.parse(params.time_max);
      if (!Number.isNaN(s) && !Number.isNaN(e) && e <= s) {
        issues.push({ error: "invalid_parameter", detail: "'time_max' must be after 'time_min'." });
      }
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Google Calendar rejected the token. Reconnect your Google account.";
    if (msg.includes("403")) return "Missing permissions. Check that the Google Calendar API is enabled and the calendar scope is granted.";
    if (msg.includes("404")) return "Calendar or event not found. Check calendar_id and event_id.";
    if (msg.includes("429")) return "Google Calendar rate limit reached. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    calendar_id: input.calendar_id,
    has_event_id: Boolean(input.event_id),
  }),
});
