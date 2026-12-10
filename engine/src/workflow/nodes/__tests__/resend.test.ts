import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { ResendNode, ResendCredentials } from "../resend";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("Resend Node", () => {
  describe("send_email", () => {
    it("sends email with correct parameters", async () => {
      const spy = mockFetch({ id: "email_123" });
      const ctx = mockContext(
        {
          operation: "send_email",
          from: "DYPAI <noreply@dypai.ai>",
          to: "user@test.com",
          subject: "Welcome",
          body_type: "html",
          html: "<h1>Hello</h1>",
          cc: "cc@test.com",
          tags: [{ name: "type", value: "welcome" }],
        },
        { credentials: { apiKey: "re_test_key" } }
      );

      const result = await ResendNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.resend.com/emails");
      expect(opts.method).toBe("POST");
      expect(opts.headers.Authorization).toBe("Bearer re_test_key");

      const body = JSON.parse(opts.body);
      expect(body.from).toBe("DYPAI <noreply@dypai.ai>");
      expect(body.to).toEqual(["user@test.com"]);
      expect(body.subject).toBe("Welcome");
      expect(body.html).toBe("<h1>Hello</h1>");
      expect(body.cc).toEqual(["cc@test.com"]);
      expect(body.tags).toHaveLength(1);

      expect(result.id).toBe("email_123");
    });

    it("sends plain text email", async () => {
      const spy = mockFetch({ id: "email_456" });
      const ctx = mockContext(
        {
          operation: "send_email",
          from: "noreply@dypai.ai",
          to: "user@test.com",
          subject: "Test",
          body_type: "text",
          text: "Plain text body",
        },
        { credentials: { apiKey: "re_test_key" } }
      );

      await ResendNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.text).toBe("Plain text body");
      expect(body.html).toBeUndefined();
    });

    it("throws on missing required fields", async () => {
      const ctx = mockContext(
        { operation: "send_email", from: "", to: "", subject: "" },
        { credentials: { apiKey: "re_test_key" } }
      );
      expect(ResendNode.run(ctx)).rejects.toThrow("required");
    });
  });

  describe("send_batch", () => {
    it("sends batch emails", async () => {
      const spy = mockFetch({ data: [{ id: "e1" }, { id: "e2" }] });
      const ctx = mockContext(
        {
          operation: "send_batch",
          from: "noreply@dypai.ai",
          emails: [
            { to: ["a@test.com"], subject: "Hi A", html: "<p>A</p>" },
            { to: ["b@test.com"], subject: "Hi B", html: "<p>B</p>" },
          ],
        },
        { credentials: { apiKey: "re_test_key" } }
      );

      const result = await ResendNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(url).toBe("https://api.resend.com/emails/batch");
      expect(result.data).toHaveLength(2);
    });
  });

  describe("get_email", () => {
    it("retrieves email by ID", async () => {
      const spy = mockFetch({ id: "email_123", status: "delivered" });
      const ctx = mockContext(
        { operation: "get_email", email_id: "email_123" },
        { credentials: { apiKey: "re_test_key" } }
      );

      const result = await ResendNode.run(ctx);
      const [url] = spy.mock.calls[0];
      expect(url).toBe("https://api.resend.com/emails/email_123");
      expect(result.status).toBe("delivered");
    });
  });

  describe("error handling", () => {
    it("throws on missing API key", async () => {
      const ctx = mockContext(
        { operation: "send_email", from: "a@b.com", to: "c@d.com", subject: "X" },
        { credentials: {} }
      );
      expect(ResendNode.run(ctx)).rejects.toThrow("API key");
    });

    it("throws on API error response", async () => {
      mockFetch({ message: "Invalid API key" }, 401);
      const ctx = mockContext(
        { operation: "send_email", from: "a@b.com", to: "c@d.com", subject: "X", body_type: "text", text: "hi" },
        { credentials: { apiKey: "re_bad_key" } }
      );
      expect(ResendNode.run(ctx)).rejects.toThrow("401");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(ResendNode.type).toBe("resend");
      expect(ResendNode.category).toBe("Communication");
      expect(ResendNode.credentials).toEqual({ type: "resend", required: true });
    });

    it("has valid credential definition", () => {
      expect(ResendCredentials.name).toBe("resend");
      expect(ResendCredentials.schema_json.properties.find((p) => p.name === "apiKey")).toBeDefined();
    });
  });
});
