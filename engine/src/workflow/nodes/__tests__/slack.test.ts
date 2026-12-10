import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { SlackNode, SlackCredentials } from "../slack";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ ok: true, ...body }), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

function mockFetchError(error: string) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ ok: false, error }), { status: 200, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

const CREDS = { botToken: "xoxb-test-token-123" };

describe("Slack Node", () => {
  describe("send_message", () => {
    it("posts message to channel", async () => {
      const spy = mockFetch({ ts: "1234567890.123456", channel: "C01ABC" });
      const ctx = mockContext(
        { operation: "send_message", channel: "C01ABC", text: "Hello from DYPAI!" },
        { credentials: CREDS }
      );

      const result = await SlackNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://slack.com/api/chat.postMessage");
      expect(opts.headers.Authorization).toBe("Bearer xoxb-test-token-123");

      const body = JSON.parse(opts.body);
      expect(body.channel).toBe("C01ABC");
      expect(body.text).toBe("Hello from DYPAI!");

      expect(result.ts).toBe("1234567890.123456");
    });

    it("sends threaded reply", async () => {
      const spy = mockFetch({ ts: "1234567891.000000", channel: "C01ABC" });
      const ctx = mockContext(
        {
          operation: "send_message",
          channel: "C01ABC",
          text: "Thread reply",
          thread_ts: "1234567890.123456",
          reply_broadcast: true,
        },
        { credentials: CREDS }
      );

      await SlackNode.run(ctx);

      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.thread_ts).toBe("1234567890.123456");
      expect(body.reply_broadcast).toBe(true);
    });
  });

  describe("update_message", () => {
    it("updates existing message", async () => {
      const spy = mockFetch({ ts: "1234567890.123456", channel: "C01ABC" });
      const ctx = mockContext(
        { operation: "update_message", channel: "C01ABC", ts: "1234567890.123456", update_text: "Updated text" },
        { credentials: CREDS }
      );

      await SlackNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(url).toBe("https://slack.com/api/chat.update");
    });
  });

  describe("list_channels", () => {
    it("returns formatted channel list", async () => {
      mockFetch({
        channels: [
          { id: "C01", name: "general", topic: { value: "General" }, purpose: { value: "Company" }, num_members: 50, is_private: false },
          { id: "C02", name: "dev", topic: { value: "" }, purpose: { value: "" }, num_members: 10, is_private: true },
        ],
      });
      const ctx = mockContext(
        { operation: "list_channels", limit: 50 },
        { credentials: CREDS }
      );

      const result = await SlackNode.run(ctx);
      expect(result.channels).toHaveLength(2);
      expect(result.channels[0].name).toBe("general");
      expect(result.channels[1].is_private).toBe(true);
    });
  });

  describe("get_user", () => {
    it("returns user info", async () => {
      mockFetch({
        user: {
          id: "U01ABC",
          name: "john",
          real_name: "John Doe",
          profile: { email: "john@test.com", title: "Developer" },
          is_admin: false,
          is_bot: false,
          tz: "Europe/Madrid",
        },
      });
      const ctx = mockContext(
        { operation: "get_user", user_id: "U01ABC" },
        { credentials: CREDS }
      );

      const result = await SlackNode.run(ctx);
      expect(result.id).toBe("U01ABC");
      expect(result.email).toBe("john@test.com");
      expect(result.timezone).toBe("Europe/Madrid");
    });
  });

  describe("add_reaction", () => {
    it("adds emoji reaction", async () => {
      const spy = mockFetch({});
      const ctx = mockContext(
        { operation: "add_reaction", channel: "C01ABC", ts: "1234567890.123456", emoji: "thumbsup" },
        { credentials: CREDS }
      );

      const result = await SlackNode.run(ctx);
      const [url] = spy.mock.calls[0];
      expect(url).toBe("https://slack.com/api/reactions.add");
      expect(result.emoji).toBe("thumbsup");
    });
  });

  describe("error handling", () => {
    it("throws on missing bot token", async () => {
      const ctx = mockContext(
        { operation: "send_message", channel: "C01", text: "hi" },
        { credentials: {} }
      );
      expect(SlackNode.run(ctx)).rejects.toThrow("bot token");
    });

    it("throws descriptive error for channel_not_found", async () => {
      mockFetchError("channel_not_found");
      const ctx = mockContext(
        { operation: "send_message", channel: "C_INVALID", text: "hi" },
        { credentials: CREDS }
      );
      expect(SlackNode.run(ctx)).rejects.toThrow("Channel not found");
    });

    it("throws descriptive error for missing_scope", async () => {
      fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error: "missing_scope", needed: "chat:write" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        })
      );
      const ctx = mockContext(
        { operation: "send_message", channel: "C01", text: "hi" },
        { credentials: CREDS }
      );
      expect(SlackNode.run(ctx)).rejects.toThrow("Missing scope");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(SlackNode.type).toBe("slack");
      expect(SlackNode.category).toBe("Communication");
      expect(SlackNode.credentials).toEqual({ type: "slack", required: true });
    });

    it("has valid credential definition", () => {
      expect(SlackCredentials.name).toBe("slack");
    });
  });
});
