import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { TelegramNode } from "../telegram";
import { mockContext } from "./helpers";

// ─── Fake fetch helper ──────────────────────────────────────────
let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  );
  return fetchSpy;
}

afterEach(() => {
  fetchSpy?.mockRestore?.();
});

// ─── Telegram fake responses ────────────────────────────────────
const FAKE_MESSAGE_RESULT = {
  ok: true,
  result: {
    message_id: 42,
    from: { id: 123456789, is_bot: true, first_name: "TestBot" },
    chat: { id: 987654321, type: "private" },
    date: 1700000000,
    text: "Hello World",
  },
};

const FAKE_PHOTO_RESULT = {
  ok: true,
  result: {
    message_id: 43,
    from: { id: 123456789, is_bot: true, first_name: "TestBot" },
    chat: { id: 987654321, type: "private" },
    date: 1700000001,
    photo: [{ file_id: "photo_abc", width: 800, height: 600 }],
  },
};

const FAKE_ERROR = {
  ok: false,
  error_code: 400,
  description: "Bad Request: chat not found",
};

// ─── Tests ──────────────────────────────────────────────────────
describe("Telegram Node", () => {
  describe("send_message", () => {
    it("sends correct request to Telegram API", async () => {
      const spy = mockFetch(FAKE_MESSAGE_RESULT);
      const ctx = mockContext(
        {
          resource: "Mensaje",
          operation: "telegram_send_message",
          chatId: "987654321",
          text: "Hello World",
          parse_mode: "MarkdownV2",
        },
        { credentials: { botToken: "123456:ABC-DEF1234" } }
      );

      const result = await TelegramNode.run(ctx);

      // Verify fetch URL includes bot token
      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.telegram.org/bot123456:ABC-DEF1234/sendMessage");
      expect(opts.method).toBe("POST");
      expect(opts.headers["Content-Type"]).toBe("application/json");

      // Verify body
      const body = JSON.parse(opts.body);
      expect(body.chat_id).toBe("987654321");
      expect(body.text).toBe("Hello World");
      expect(body.parse_mode).toBe("MarkdownV2");

      // Verify mapped response
      expect(result.success).toBe(true);
      expect(result.output.data.message_id).toBe(42);
    });
  });

  describe("send_photo", () => {
    it("sends photo with caption", async () => {
      const spy = mockFetch(FAKE_PHOTO_RESULT);
      const ctx = mockContext(
        {
          resource: "Multimedia",
          operation: "telegram_send_photo",
          chatId: "987654321",
          photo: "https://example.com/image.jpg",
          caption: "Test photo",
        },
        { credentials: { botToken: "123456:ABC-DEF1234" } }
      );

      const result = await TelegramNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.telegram.org/bot123456:ABC-DEF1234/sendPhoto");

      const body = JSON.parse(opts.body);
      expect(body.chat_id).toBe("987654321");
      expect(body.photo).toBe("https://example.com/image.jpg");
      expect(body.caption).toBe("Test photo");

      expect(result.success).toBe(true);
      expect(result.output.data.photo).toBeDefined();
    });
  });

  describe("error handling", () => {
    it("throws on Telegram API error response", async () => {
      mockFetch(FAKE_ERROR);
      const ctx = mockContext(
        {
          resource: "Mensaje",
          operation: "telegram_send_message",
          chatId: "invalid",
          text: "test",
        },
        { credentials: { botToken: "123456:ABC-DEF1234" } }
      );

      // The Telegram node checks for ok: false in the response
      expect(TelegramNode.run(ctx)).rejects.toThrow("chat not found");
    });

    it("throws when no bot token is provided", async () => {
      const ctx = mockContext(
        { resource: "Mensaje", operation: "telegram_send_message", chatId: "123", text: "hi" },
        { credentials: {} }
      );
      expect(TelegramNode.run(ctx)).rejects.toThrow("Bot Token missing");
    });

    it("throws on unknown operation", async () => {
      const ctx = mockContext(
        { operation: "telegram_nonexistent" },
        { credentials: { botToken: "123456:ABC-DEF1234" } }
      );
      expect(TelegramNode.run(ctx)).rejects.toThrow("no encontrada");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(TelegramNode.type).toBe("telegram");
      expect(TelegramNode.category).toBe("Communication");
      expect(TelegramNode.credentials).toEqual({ type: "telegram", required: true });
    });

    it("has resource and operation parameters", () => {
      const resourceParam = TelegramNode.parameters.find((p: any) => p.name === "resource");
      expect(resourceParam).toBeDefined();
      expect((resourceParam as any).options.length).toBeGreaterThanOrEqual(2); // Mensaje, Multimedia, etc.
    });
  });
});
