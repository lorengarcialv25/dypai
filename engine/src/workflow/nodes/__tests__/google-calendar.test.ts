import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { GoogleCalendarNode } from "../google-calendar";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("Google Calendar Node", () => {
  // OAuth2 path: the shared helper returns credentials.access_token as-is.
  const creds = { credentials: { auth_type: "oauth2", access_token: "ya29.TOKEN" } };

  it("creates a timed event with attendees and bearer auth", async () => {
    const spy = mockFetch({ id: "ev1", htmlLink: "https://cal/ev1" });
    const ctx = mockContext(
      {
        resource: "event",
        operation: "event_create",
        calendar_id: "primary",
        summary: "Sprint review",
        start: "2026-08-10T09:00:00Z",
        end: "2026-08-10T10:00:00Z",
        attendees: "ana@test.com, luis@test.com",
        location: "Sala 2",
      },
      creds
    );
    const result = await GoogleCalendarNode.run(ctx);

    expect(result.id).toBe("ev1");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    expect(opts.method).toBe("POST");
    expect(opts.headers.Authorization).toBe("Bearer ya29.TOKEN");

    const body = JSON.parse(opts.body);
    expect(body.summary).toBe("Sprint review");
    expect(body.start).toEqual({ dateTime: "2026-08-10T09:00:00.000Z" });
    expect(body.attendees).toEqual([{ email: "ana@test.com" }, { email: "luis@test.com" }]);
    expect(body.location).toBe("Sala 2");
  });

  it("sends day-only dates for all-day events", async () => {
    const spy = mockFetch({ id: "ev2" });
    const ctx = mockContext(
      {
        resource: "event", operation: "event_create", calendar_id: "primary",
        summary: "Festivo", start: "2026-08-15T00:00:00Z", end: "2026-08-16T00:00:00Z", all_day: true,
      },
      creds
    );
    await GoogleCalendarNode.run(ctx);

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.start).toEqual({ date: "2026-08-15" });
    expect(body.end).toEqual({ date: "2026-08-16" });
  });

  it("attaches the timezone to timed events", async () => {
    const spy = mockFetch({ id: "ev3" });
    const ctx = mockContext(
      {
        resource: "event", operation: "event_create", calendar_id: "primary",
        start: "2026-08-10T09:00:00Z", end: "2026-08-10T10:00:00Z", timezone: "Europe/Madrid",
      },
      creds
    );
    await GoogleCalendarNode.run(ctx);

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.start.timeZone).toBe("Europe/Madrid");
  });

  it("requests conferenceDataVersion when adding a Meet link", async () => {
    const spy = mockFetch({ id: "ev4", hangoutLink: "https://meet.google.com/abc" });
    const ctx = mockContext(
      {
        resource: "event", operation: "event_create", calendar_id: "primary",
        start: "2026-08-10T09:00:00Z", end: "2026-08-10T10:00:00Z", create_meet_link: true,
      },
      creds
    );
    await GoogleCalendarNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("conferenceDataVersion=1");
    const body = JSON.parse(opts.body);
    expect(body.conferenceData.createRequest.conferenceSolutionKey.type).toBe("hangoutsMeet");
  });

  it("percent-encodes email-style calendar IDs exactly once", async () => {
    const spy = mockFetch({ items: [] });
    const ctx = mockContext(
      { resource: "event", operation: "event_get_many", calendar_id: "team@empresa.com" },
      creds
    );
    await GoogleCalendarNode.run(ctx);

    const url = spy.mock.calls[0][0];
    expect(url).toContain("/calendars/team%40empresa.com/events");
    expect(url).not.toContain("%2540");
  });

  it("does not double-encode an already-encoded calendar ID", async () => {
    const spy = mockFetch({ items: [] });
    const ctx = mockContext(
      { resource: "event", operation: "event_get_many", calendar_id: "team%40empresa.com" },
      creds
    );
    await GoogleCalendarNode.run(ctx);

    expect(spy.mock.calls[0][0]).toContain("/calendars/team%40empresa.com/events");
  });

  it("lists events with range filters and unwraps items", async () => {
    const spy = mockFetch({ items: [{ id: "a" }, { id: "b" }], nextPageToken: "tok" });
    const ctx = mockContext(
      {
        resource: "event", operation: "event_get_many", calendar_id: "primary",
        time_min: "2026-08-01T00:00:00Z", time_max: "2026-08-31T00:00:00Z", query: "review", limit: 10,
      },
      creds
    );
    const result = await GoogleCalendarNode.run(ctx);

    expect(result.events).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.next_page_token).toBe("tok");
    const url = spy.mock.calls[0][0];
    expect(url).toContain("timeMin=2026-08-01T00%3A00%3A00.000Z");
    expect(url).toContain("q=review");
    expect(url).toContain("singleEvents=true");
    expect(url).toContain("maxResults=10");
  });

  it("drops orderBy=startTime when recurring events are not expanded", async () => {
    const spy = mockFetch({ items: [] });
    const ctx = mockContext(
      {
        resource: "event", operation: "event_get_many", calendar_id: "primary",
        single_events: false, order_by: "startTime",
      },
      creds
    );
    await GoogleCalendarNode.run(ctx);

    const url = spy.mock.calls[0][0];
    expect(url).toContain("singleEvents=false");
    expect(url).not.toContain("orderBy");
  });

  it("updates with PATCH so untouched fields survive", async () => {
    const spy = mockFetch({ id: "ev1", summary: "Nuevo" });
    const ctx = mockContext(
      {
        resource: "event", operation: "event_update", calendar_id: "primary",
        event_id: "ev1", summary: "Nuevo", send_updates: "all",
      },
      creds
    );
    await GoogleCalendarNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(opts.method).toBe("PATCH");
    expect(url).toContain("/events/ev1");
    expect(url).toContain("sendUpdates=all");
    expect(JSON.parse(opts.body)).toEqual({ summary: "Nuevo" });
  });

  it("omits sendUpdates when set to none", async () => {
    const spy = mockFetch({ id: "ev1" });
    const ctx = mockContext(
      { resource: "event", operation: "event_update", calendar_id: "primary", event_id: "ev1",
        summary: "X", send_updates: "none" },
      creds
    );
    await GoogleCalendarNode.run(ctx);
    expect(spy.mock.calls[0][0]).not.toContain("sendUpdates");
  });

  it("quick-adds from natural language", async () => {
    const spy = mockFetch({ id: "ev9", summary: "Comida con Ana" });
    const ctx = mockContext(
      { resource: "event", operation: "event_quick_add", calendar_id: "primary", text: "Comida con Ana mañana a la 1" },
      creds
    );
    const result = await GoogleCalendarNode.run(ctx);

    expect(result.id).toBe("ev9");
    const url = spy.mock.calls[0][0];
    expect(url).toContain("/events/quickAdd");
    expect(url).toContain("text=Comida+con+Ana");
  });

  it("reports availability as a boolean", async () => {
    mockFetch({ calendars: { primary: { busy: [] } } });
    const ctx = mockContext(
      {
        resource: "calendar", operation: "calendar_availability", calendar_id: "primary",
        time_min: "2026-08-10T09:00:00Z", time_max: "2026-08-10T18:00:00Z",
      },
      creds
    );
    expect(await GoogleCalendarNode.run(ctx)).toEqual({ available: true, busy_slots: [] });
  });

  it("returns busy slots when asked for them", async () => {
    const busy = [{ start: "2026-08-10T09:00:00Z", end: "2026-08-10T10:00:00Z" }];
    mockFetch({ calendars: { primary: { busy } } });
    const ctx = mockContext(
      {
        resource: "calendar", operation: "calendar_availability", calendar_id: "primary",
        time_min: "2026-08-10T09:00:00Z", time_max: "2026-08-10T18:00:00Z",
        availability_format: "busy_slots",
      },
      creds
    );
    expect(await GoogleCalendarNode.run(ctx)).toEqual({ busy_slots: busy, total: 1 });
  });

  it("surfaces per-calendar freeBusy errors hidden inside a 200", async () => {
    mockFetch({ calendars: { primary: { errors: [{ reason: "notFound" }] } } });
    const ctx = mockContext(
      {
        resource: "calendar", operation: "calendar_availability", calendar_id: "primary",
        time_min: "2026-08-10T09:00:00Z", time_max: "2026-08-10T18:00:00Z",
      },
      creds
    );
    await expect(GoogleCalendarNode.run(ctx)).rejects.toThrow("notFound");
  });

  it("lists calendars", async () => {
    const spy = mockFetch({ items: [{ id: "primary" }, { id: "team@x.com" }] });
    const ctx = mockContext({ resource: "calendar", operation: "calendar_get_many" }, creds);
    const result = await GoogleCalendarNode.run(ctx);

    expect(result.calendars).toHaveLength(2);
    expect(spy.mock.calls[0][0]).toContain("/users/me/calendarList");
  });

  it("rejects an invalid date instead of sending it", async () => {
    mockFetch({});
    const ctx = mockContext(
      { resource: "event", operation: "event_create", calendar_id: "primary", start: "no-es-fecha", end: "2026-08-10T10:00:00Z" },
      creds
    );
    await expect(GoogleCalendarNode.run(ctx)).rejects.toThrow("'start' is not a valid date");
  });

  it("fails clearly when the OAuth token is missing", async () => {
    const ctx = mockContext(
      { resource: "calendar", operation: "calendar_get_many" },
      { credentials: { auth_type: "oauth2" } }
    );
    await expect(GoogleCalendarNode.run(ctx)).rejects.toThrow("OAuth2 access token is required");
  });

  it("normalizes Google auth and permission errors", () => {
    const norm = (message: string) =>
      GoogleCalendarNode.normalizeError!({
        error: new Error(message), step: { node_type: "google_calendar" }, input: {}, context: {} as any,
      });
    expect(norm("Google Calendar API error (401): bad")).toContain("Reconnect your Google account");
    expect(norm("Google Calendar API error (403): nope")).toContain("Calendar API is enabled");
  });

  describe("validate()", () => {
    it("requires a field to change on update", () => {
      const issues = GoogleCalendarNode.validate!({ operation: "event_update", event_id: "ev1" });
      expect(issues[0].error).toBe("parameter_missing");
    });

    it("rejects an event that ends before it starts", () => {
      const issues = GoogleCalendarNode.validate!({
        operation: "event_create", start: "2026-08-10T10:00:00Z", end: "2026-08-10T09:00:00Z",
      });
      expect(issues[0].detail).toContain("'end' must be at or after 'start'");
    });

    it("accepts a well-formed event", () => {
      expect(GoogleCalendarNode.validate!({
        operation: "event_create", start: "2026-08-10T09:00:00Z", end: "2026-08-10T10:00:00Z",
      })).toEqual([]);
    });

    it("rejects an empty availability window", () => {
      const issues = GoogleCalendarNode.validate!({
        operation: "calendar_availability", time_min: "2026-08-10T09:00:00Z", time_max: "2026-08-10T09:00:00Z",
      });
      expect(issues[0].detail).toContain("'time_max' must be after 'time_min'");
    });
  });
});
