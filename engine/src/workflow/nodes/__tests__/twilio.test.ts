import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { TwilioNode, TwilioCredentials } from "../twilio";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

const CREDS = { accountSid: "AC_test_sid", authToken: "test_auth_token" };
const BASE_URL = `https://api.twilio.com/2010-04-01/Accounts/${CREDS.accountSid}`;

// ─── Send SMS ───────────────────────────────────────────────────

describe("Twilio Node", () => {
  describe("send_sms", () => {
    it("sends SMS with correct parameters", async () => {
      const spy = mockFetch({ sid: "SM123", status: "queued", to: "+15551234567", from: "+15559876543" });

      const ctx = mockContext(
        { operation: "send_sms", from: "+15559876543", to: "+15551234567", body: "Hello from DYPAI" },
        { credentials: CREDS },
      );

      const result = await TwilioNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/Messages.json`);
      expect(opts.method).toBe("POST");
      expect(opts.headers.Authorization).toContain("Basic ");
      expect(opts.body).toContain("From=%2B15559876543");
      expect(opts.body).toContain("To=%2B15551234567");
      expect(opts.body).toContain("Body=Hello+from+DYPAI");

      expect(result.sid).toBe("SM123");
      expect(result.status).toBe("queued");
    });

    it("sends MMS with media URL", async () => {
      const spy = mockFetch({ sid: "MM123", status: "queued" });

      const ctx = mockContext(
        {
          operation: "send_sms",
          from: "+15559876543",
          to: "+15551234567",
          body: "Check this image",
          media_url: "https://example.com/photo.jpg",
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("MediaUrl=https%3A%2F%2Fexample.com%2Fphoto.jpg");
    });

    it("sends via Messaging Service SID instead of From number", async () => {
      const spy = mockFetch({ sid: "SM456", status: "queued" });

      const ctx = mockContext(
        {
          operation: "send_sms",
          to: "+15551234567",
          body: "Via messaging service",
          messaging_service_sid: "MG_test",
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("MessagingServiceSid=MG_test");
      expect(opts.body).not.toContain("From=");
    });

    it("includes status callback when provided", async () => {
      const spy = mockFetch({ sid: "SM789", status: "queued" });

      const ctx = mockContext(
        {
          operation: "send_sms",
          from: "+15559876543",
          to: "+15551234567",
          body: "Hello",
          status_callback: "https://myapp.com/status",
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("StatusCallback=https%3A%2F%2Fmyapp.com%2Fstatus");
    });

    it("throws on missing body", async () => {
      const ctx = mockContext(
        { operation: "send_sms", from: "+15559876543", to: "+15551234567", body: "" },
        { credentials: CREDS },
      );
      expect(TwilioNode.run(ctx)).rejects.toThrow("body");
    });

    it("throws on missing credentials", async () => {
      const ctx = mockContext(
        { operation: "send_sms", from: "+15559876543", to: "+15551234567", body: "Hello" },
        { credentials: {} },
      );
      expect(TwilioNode.run(ctx)).rejects.toThrow("Account SID");
    });
  });

  // ─── Send WhatsApp ──────────────────────────────────────────────

  describe("send_whatsapp", () => {
    it("prefixes numbers with whatsapp:", async () => {
      const spy = mockFetch({ sid: "SM_WA_123", status: "queued" });

      const ctx = mockContext(
        { operation: "send_whatsapp", from: "+14155238886", to: "+15551234567", body: "Hello via WhatsApp" },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("From=whatsapp%3A%2B14155238886");
      expect(opts.body).toContain("To=whatsapp%3A%2B15551234567");
    });

    it("does not double-prefix whatsapp:", async () => {
      const spy = mockFetch({ sid: "SM_WA_456", status: "queued" });

      const ctx = mockContext(
        { operation: "send_whatsapp", from: "whatsapp:+14155238886", to: "whatsapp:+15551234567", body: "Hi" },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      const body = decodeURIComponent(opts.body);
      // Should appear exactly once, not whatsapp:whatsapp:
      expect(body).toContain("From=whatsapp:+14155238886");
      expect(body).not.toContain("whatsapp:whatsapp:");
    });

    it("sends content template with variables", async () => {
      const spy = mockFetch({ sid: "SM_TPL", status: "queued" });

      const ctx = mockContext(
        {
          operation: "send_whatsapp",
          from: "+14155238886",
          to: "+15551234567",
          content_sid: "HX_template_123",
          content_variables: { "1": "John", "2": "Order #5678" },
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("ContentSid=HX_template_123");
      expect(opts.body).toContain("ContentVariables=");
      // Body is not required when using template
      expect(opts.body).not.toContain("Body=");
    });

    it("sends template with body as fallback", async () => {
      const spy = mockFetch({ sid: "SM_TPL2", status: "queued" });

      const ctx = mockContext(
        {
          operation: "send_whatsapp",
          from: "+14155238886",
          to: "+15551234567",
          body: "Fallback text",
          content_sid: "HX_template_456",
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("ContentSid=HX_template_456");
      expect(opts.body).toContain("Body=Fallback");
    });

    it("throws when neither body nor content_sid provided", async () => {
      const ctx = mockContext(
        { operation: "send_whatsapp", from: "+14155238886", to: "+15551234567" },
        { credentials: CREDS },
      );
      expect(TwilioNode.run(ctx)).rejects.toThrow("body or Content Template");
    });

    it("includes media URL for WhatsApp", async () => {
      const spy = mockFetch({ sid: "SM_WA_789", status: "queued" });

      const ctx = mockContext(
        {
          operation: "send_whatsapp",
          from: "+14155238886",
          to: "+15551234567",
          body: "See image",
          media_url: "https://example.com/photo.png",
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);
      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("MediaUrl=");
    });
  });

  // ─── Make Call ────────────────────────────────────────────────

  describe("make_call", () => {
    it("makes a call with plain text (auto-wraps in TwiML)", async () => {
      const spy = mockFetch({ sid: "CA123", status: "queued", from: "+15559876543", to: "+15551234567" });

      const ctx = mockContext(
        {
          operation: "make_call",
          from: "+15559876543",
          to: "+15551234567",
          twiml: "Hello, this is a test call.",
          is_twiml: false,
        },
        { credentials: CREDS },
      );

      const result = await TwilioNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/Calls.json`);
      expect(opts.method).toBe("POST");

      const body = decodeURIComponent(opts.body.replace(/\+/g, " "));
      expect(body).toContain("Twiml=<Response><Say>Hello, this is a test call.</Say></Response>");

      expect(result.sid).toBe("CA123");
    });

    it("makes a call with raw TwiML", async () => {
      const spy = mockFetch({ sid: "CA456", status: "queued" });
      const rawTwiml = '<Response><Say voice="alice">Custom voice</Say><Play>https://example.com/audio.mp3</Play></Response>';

      const ctx = mockContext(
        {
          operation: "make_call",
          from: "+15559876543",
          to: "+15551234567",
          twiml: rawTwiml,
          is_twiml: true,
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      const body = decodeURIComponent(opts.body.replace(/\+/g, " "));
      expect(body).toContain(`Twiml=${rawTwiml}`);
    });

    it("uses TwiML URL when provided (overrides inline twiml)", async () => {
      const spy = mockFetch({ sid: "CA789", status: "queued" });

      const ctx = mockContext(
        {
          operation: "make_call",
          from: "+15559876543",
          to: "+15551234567",
          call_url: "https://myapp.com/twiml-response",
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("Url=");
      expect(opts.body).not.toContain("Twiml=");
    });

    it("escapes XML special characters in plain text", async () => {
      const spy = mockFetch({ sid: "CA_ESC", status: "queued" });

      const ctx = mockContext(
        {
          operation: "make_call",
          from: "+15559876543",
          to: "+15551234567",
          twiml: 'Price is <$5 & "free" for you',
          is_twiml: false,
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      const body = decodeURIComponent(opts.body);
      expect(body).toContain("&lt;");
      expect(body).toContain("&amp;");
      expect(body).toContain("&quot;");
      expect(body).not.toContain("<$5");
    });

    it("passes timeout, record, and machine detection", async () => {
      const spy = mockFetch({ sid: "CA_OPTS", status: "queued" });

      const ctx = mockContext(
        {
          operation: "make_call",
          from: "+15559876543",
          to: "+15551234567",
          twiml: "Hello",
          is_twiml: false,
          timeout: 60,
          record: true,
          machine_detection: "DetectMessageEnd",
        },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.body).toContain("Timeout=60");
      expect(opts.body).toContain("Record=true");
      expect(opts.body).toContain("MachineDetection=DetectMessageEnd");
    });
  });

  // ─── Get Message ──────────────────────────────────────────────

  describe("get_message", () => {
    it("fetches message by SID", async () => {
      const spy = mockFetch({ sid: "SM_FETCH", status: "delivered", body: "Hello", to: "+15551234567" });

      const ctx = mockContext(
        { operation: "get_message", message_sid: "SM_FETCH" },
        { credentials: CREDS },
      );

      const result = await TwilioNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/Messages/SM_FETCH.json`);
      expect(opts.method).toBe("GET");
      expect(result.sid).toBe("SM_FETCH");
      expect(result.status).toBe("delivered");
    });

    it("throws on missing SID", async () => {
      const ctx = mockContext({ operation: "get_message", message_sid: "" }, { credentials: CREDS });
      expect(TwilioNode.run(ctx)).rejects.toThrow("SID");
    });
  });

  // ─── List Messages ────────────────────────────────────────────

  describe("list_messages", () => {
    it("lists messages with filters", async () => {
      const spy = mockFetch({
        messages: [
          { sid: "SM1", status: "delivered" },
          { sid: "SM2", status: "sent" },
        ],
      });

      const ctx = mockContext(
        {
          operation: "list_messages",
          filter_to: "+15551234567",
          filter_status: "delivered",
          limit: 10,
        },
        { credentials: CREDS },
      );

      const result = await TwilioNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(url).toContain("To=%2B15551234567");
      expect(url).toContain("Status=delivered");
      expect(url).toContain("PageSize=10");
      expect(result.messages).toHaveLength(2);
      expect(result.total).toBe(2);
    });

    it("caps limit at 1000", async () => {
      const spy = mockFetch({ messages: [] });

      const ctx = mockContext(
        { operation: "list_messages", limit: 5000 },
        { credentials: CREDS },
      );

      await TwilioNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(url).toContain("PageSize=1000");
    });
  });

  // ─── Get Call ─────────────────────────────────────────────────

  describe("get_call", () => {
    it("fetches call by SID", async () => {
      const spy = mockFetch({ sid: "CA_FETCH", status: "completed", duration: "42" });

      const ctx = mockContext(
        { operation: "get_call", call_sid: "CA_FETCH" },
        { credentials: CREDS },
      );

      const result = await TwilioNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/Calls/CA_FETCH.json`);
      expect(result.sid).toBe("CA_FETCH");
      expect(result.duration).toBe("42");
    });
  });

  // ─── List Calls ───────────────────────────────────────────────

  describe("list_calls", () => {
    it("lists calls with filters", async () => {
      const spy = mockFetch({
        calls: [
          { sid: "CA1", status: "completed" },
          { sid: "CA2", status: "busy" },
        ],
      });

      const ctx = mockContext(
        { operation: "list_calls", filter_from: "+15559876543", limit: 5 },
        { credentials: CREDS },
      );

      const result = await TwilioNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(url).toContain("From=%2B15559876543");
      expect(url).toContain("PageSize=5");
      expect(result.calls).toHaveLength(2);
      expect(result.total).toBe(2);
    });
  });

  // ─── Error Handling ───────────────────────────────────────────

  describe("error handling", () => {
    it("throws descriptive error on API failure", async () => {
      mockFetch({ message: "The 'To' number is not a valid phone number.", code: 21211 }, 400);

      const ctx = mockContext(
        { operation: "send_sms", from: "+15559876543", to: "invalid", body: "Test" },
        { credentials: CREDS },
      );

      expect(TwilioNode.run(ctx)).rejects.toThrow("not a valid phone number");
    });

    it("throws on unknown operation", async () => {
      const ctx = mockContext({ operation: "unknown_op" }, { credentials: CREDS });
      expect(TwilioNode.run(ctx)).rejects.toThrow("Unknown Twilio operation");
    });
  });

  // ─── Metadata ─────────────────────────────────────────────────

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(TwilioNode.type).toBe("twilio");
      expect(TwilioNode.displayName).toBe("Twilio");
      expect(TwilioNode.category).toBe("Communication");
      expect(TwilioNode.credentials).toEqual({ type: "twilio", required: true });
      expect(TwilioNode.callableByAgent).toBe(true);
    });

    it("has all 7 operations", () => {
      const opParam = TwilioNode.parameters.find((p) => p.name === "operation");
      expect(opParam?.options).toHaveLength(7);
      const values = opParam!.options!.map((o) => o.value);
      expect(values).toContain("send_sms");
      expect(values).toContain("send_whatsapp");
      expect(values).toContain("make_call");
      expect(values).toContain("get_message");
      expect(values).toContain("list_messages");
      expect(values).toContain("get_call");
      expect(values).toContain("list_calls");
    });

    it("has valid credential definition", () => {
      expect(TwilioCredentials.name).toBe("twilio");
      expect(TwilioCredentials.schema_json.properties).toHaveLength(2);
      expect(TwilioCredentials.schema_json.properties[0].name).toBe("accountSid");
      expect(TwilioCredentials.schema_json.properties[1].name).toBe("authToken");
    });
  });
});
