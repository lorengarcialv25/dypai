import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { TwilioTriggerNode } from "../twilio/trigger";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(...responses: Array<{ body: any; status?: number }>) {
  let callIndex = 0;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => {
    const resp = responses[Math.min(callIndex++, responses.length - 1)];
    return new Response(JSON.stringify(resp.body), {
      status: resp.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

// ─── Metadata ───────────────────────────────────────────────────

describe("Twilio Trigger Node", () => {
  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(TwilioTriggerNode.type).toBe("twilio_trigger");
      expect(TwilioTriggerNode.is_trigger).toBe(true);
      expect(TwilioTriggerNode.requires_registration).toBe(true);
      expect(TwilioTriggerNode.credentials).toEqual({ type: "twilio", required: true });
    });

    it("has 3 event options", () => {
      const eventParam = TwilioTriggerNode.parameters.find((p: any) => p.name === "event");
      expect(eventParam?.options).toHaveLength(3);
      const values = eventParam!.options!.map((o: any) => o.value);
      expect(values).toContain("incoming_message");
      expect(values).toContain("incoming_call");
      expect(values).toContain("all");
    });
  });

  // ─── run() — Processing incoming webhooks ─────────────────────

  describe("run", () => {
    it("processes incoming SMS webhook data", async () => {
      const ctx = mockContext({}, {
        initialData: {
          MessageSid: "SM_incoming_123",
          From: "+15551234567",
          To: "+15559876543",
          Body: "Hello from a user",
          Direction: "inbound",
          Status: "received",
        },
      });

      const result = await TwilioTriggerNode.run(ctx);

      expect(result.success).toBe(true);
      expect(result.output.message_sid).toBe("SM_incoming_123");
      expect(result.output.from).toBe("+15551234567");
      expect(result.output.to).toBe("+15559876543");
      expect(result.output.body).toBe("Hello from a user");
      expect(result.output.is_whatsapp).toBe(false);
    });

    it("processes incoming WhatsApp webhook data", async () => {
      const ctx = mockContext({}, {
        initialData: {
          MessageSid: "SM_wa_incoming",
          From: "whatsapp:+15551234567",
          To: "whatsapp:+15559876543",
          Body: "Hello via WhatsApp",
          Direction: "inbound",
          Status: "received",
        },
      });

      const result = await TwilioTriggerNode.run(ctx);

      expect(result.success).toBe(true);
      expect(result.output.from).toBe("whatsapp:+15551234567");
      expect(result.output.body).toBe("Hello via WhatsApp");
      expect(result.output.is_whatsapp).toBe(true);
    });

    it("processes Twilio Events API format", async () => {
      const ctx = mockContext({}, {
        initialData: {
          type: "com.twilio.messaging.inbound-message.received",
          data: {
            messageSid: "SM_events_123",
            from: "whatsapp:+15551234567",
            to: "whatsapp:+15559876543",
            body: "Events API message",
            direction: "inbound",
            status: "received",
          },
        },
      });

      const result = await TwilioTriggerNode.run(ctx);

      expect(result.success).toBe(true);
      expect(result.output.message_sid).toBe("SM_events_123");
      expect(result.output.from).toBe("whatsapp:+15551234567");
      expect(result.output.body).toBe("Events API message");
      expect(result.output.is_whatsapp).toBe(true);
    });

    it("handles call summary event", async () => {
      const ctx = mockContext({}, {
        initialData: {
          type: "com.twilio.voice.insights.call-summary.complete",
          data: {
            callSid: "CA_incoming",
            from: "+15551234567",
            to: "+15559876543",
            duration: 42,
            status: "completed",
          },
        },
      });

      const result = await TwilioTriggerNode.run(ctx);

      expect(result.success).toBe(true);
      expect(result.output.from).toBe("+15551234567");
      expect(result.output.is_whatsapp).toBe(false);
    });

    it("passes through all original webhook data", async () => {
      const ctx = mockContext({}, {
        initialData: {
          AccountSid: "AC_test",
          MessageSid: "SM_full",
          From: "+15551234567",
          To: "+15559876543",
          Body: "Full data test",
          NumMedia: "0",
          NumSegments: "1",
          SmsStatus: "received",
          ApiVersion: "2010-04-01",
        },
      });

      const result = await TwilioTriggerNode.run(ctx);

      // All original fields should be present
      expect(result.output.AccountSid).toBe("AC_test");
      expect(result.output.NumMedia).toBe("0");
      expect(result.output.ApiVersion).toBe("2010-04-01");
      // Plus convenience fields
      expect(result.output.message_sid).toBe("SM_full");
      expect(result.output.body).toBe("Full data test");
    });
  });
});
