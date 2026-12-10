import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { WhatsAppNode, WhatsAppCredentials } from "../whatsapp";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

const CREDS = { accessToken: "EAAtest123", phoneNumberId: "123456789" };

const SUCCESS_RESPONSE = {
  messaging_product: "whatsapp",
  contacts: [{ input: "+34612345678", wa_id: "34612345678" }],
  messages: [{ id: "wamid.abc123", message_status: "accepted" }],
};

describe("WhatsApp Node", () => {
  describe("send_text", () => {
    it("sends text message with correct body", async () => {
      const spy = mockFetch(SUCCESS_RESPONSE);
      const ctx = mockContext(
        { operation: "send_text", to: "+34 612 345 678", text_body: "Hello from DYPAI", preview_url: false },
        { credentials: CREDS }
      );

      const result = await WhatsAppNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://graph.facebook.com/v25.0/123456789/messages");
      expect(opts.headers.Authorization).toBe("Bearer EAAtest123");

      const body = JSON.parse(opts.body);
      expect(body.messaging_product).toBe("whatsapp");
      expect(body.to).toBe("34612345678"); // sanitized
      expect(body.type).toBe("text");
      expect(body.text.body).toBe("Hello from DYPAI");

      expect(result.message_id).toBe("wamid.abc123");
    });
  });

  describe("send_template", () => {
    it("sends template with language", async () => {
      const spy = mockFetch(SUCCESS_RESPONSE);
      const ctx = mockContext(
        {
          operation: "send_template",
          to: "+34612345678",
          template_name: "hello_world",
          template_language: "es_ES",
        },
        { credentials: CREDS }
      );

      await WhatsAppNode.run(ctx);

      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.type).toBe("template");
      expect(body.template.name).toBe("hello_world");
      expect(body.template.language.code).toBe("es_ES");
    });
  });

  describe("send_image", () => {
    it("sends image with caption", async () => {
      const spy = mockFetch(SUCCESS_RESPONSE);
      const ctx = mockContext(
        {
          operation: "send_image",
          to: "+34612345678",
          media_url: "https://example.com/img.jpg",
          media_caption: "Check this out",
        },
        { credentials: CREDS }
      );

      await WhatsAppNode.run(ctx);

      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.type).toBe("image");
      expect(body.image.link).toBe("https://example.com/img.jpg");
      expect(body.image.caption).toBe("Check this out");
    });
  });

  describe("send_location", () => {
    it("sends location with name", async () => {
      const spy = mockFetch(SUCCESS_RESPONSE);
      const ctx = mockContext(
        {
          operation: "send_location",
          to: "+34612345678",
          latitude: 40.4168,
          longitude: -3.7038,
          location_name: "Madrid",
          location_address: "Puerta del Sol",
        },
        { credentials: CREDS }
      );

      await WhatsAppNode.run(ctx);

      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.type).toBe("location");
      expect(body.location.latitude).toBe(40.4168);
      expect(body.location.name).toBe("Madrid");
    });
  });

  describe("error handling", () => {
    it("throws on missing credentials", async () => {
      const ctx = mockContext(
        { operation: "send_text", to: "+34612345678", text_body: "hi" },
        { credentials: {} }
      );
      expect(WhatsAppNode.run(ctx)).rejects.toThrow("access token");
    });

    it("throws on API error", async () => {
      mockFetch({ error: { message: "Invalid phone number", type: "OAuthException" } }, 400);
      const ctx = mockContext(
        { operation: "send_text", to: "invalid", text_body: "hi" },
        { credentials: CREDS }
      );
      expect(WhatsAppNode.run(ctx)).rejects.toThrow("Invalid phone number");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(WhatsAppNode.type).toBe("whatsapp");
      expect(WhatsAppNode.category).toBe("Communication");
    });

    it("has valid credential definition", () => {
      expect(WhatsAppCredentials.name).toBe("whatsapp");
      expect(WhatsAppCredentials.schema_json.properties).toHaveLength(2);
    });
  });
});
