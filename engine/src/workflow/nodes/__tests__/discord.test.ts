import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { DiscordNode } from "../discord";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("Discord Node", () => {
  it("sends message to channel", async () => {
    const spy = mockFetch({ id: "msg_123", channel_id: "ch_1", content: "Hello" });
    const ctx = mockContext(
      { resource: "message", operation: "send_message", channel_id: "ch_1", content: "Hello" },
      { credentials: { botToken: "test-bot-token" } }
    );
    const result = await DiscordNode.run(ctx);
    expect(result.message_id).toBe("msg_123");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://discord.com/api/v10/channels/ch_1/messages");
    expect(opts.method).toBe("POST");
    expect(opts.headers.Authorization).toBe("Bot test-bot-token");
    expect(JSON.parse(opts.body).content).toBe("Hello");
  });

  it("sends message with embed", async () => {
    const spy = mockFetch({ id: "msg_456", channel_id: "ch_1", content: "Hi" });
    const ctx = mockContext(
      { resource: "message", operation: "send_message", channel_id: "ch_1", content: "Hi", embed: { title: "Test", color: 5814783 } },
      { credentials: { botToken: "tok" } }
    );
    await DiscordNode.run(ctx);
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.embeds).toHaveLength(1);
    expect(body.embeds[0].title).toBe("Test");
  });

  it("gets channels from guild", async () => {
    const spy = mockFetch([{ id: "ch_1", name: "general" }]);
    const ctx = mockContext(
      { resource: "channel", operation: "get_channels", guild_id: "guild_1" },
      { credentials: { botToken: "tok" } }
    );
    const result = await DiscordNode.run(ctx);
    expect(result).toHaveLength(1);
    expect(spy.mock.calls[0][0]).toContain("/guilds/guild_1/channels");
  });

  it("adds role to member", async () => {
    const spy = mockFetch({}, 204);
    const ctx = mockContext(
      { resource: "member", operation: "add_role", guild_id: "g1", user_id: "u1", role_id: "r1" },
      { credentials: { botToken: "tok" } }
    );
    const result = await DiscordNode.run(ctx);
    expect(result.added).toBe(true);
    expect(spy.mock.calls[0][0]).toContain("/guilds/g1/members/u1/roles/r1");
    expect(spy.mock.calls[0][1].method).toBe("PUT");
  });

  it("sends webhook message without bot token", async () => {
    const spy = mockFetch({}, 204);
    const ctx = mockContext(
      { resource: "webhook", operation: "webhook_send", webhook_url: "https://discord.com/api/webhooks/123/abc", content: "Webhook msg" },
      { credentials: {} }
    );
    const result = await DiscordNode.run(ctx);
    expect(result.sent).toBe(true);
    expect(spy.mock.calls[0][0]).toBe("https://discord.com/api/webhooks/123/abc");
  });

  it("throws on API error", async () => {
    mockFetch({ message: "Unknown Channel" }, 404);
    const ctx = mockContext(
      { resource: "message", operation: "send_message", channel_id: "bad", content: "Hi" },
      { credentials: { botToken: "tok" } }
    );
    await expect(DiscordNode.run(ctx)).rejects.toThrow("404");
  });
});
