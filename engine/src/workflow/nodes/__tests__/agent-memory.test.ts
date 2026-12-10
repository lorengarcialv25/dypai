import { describe, it, expect, beforeEach } from "bun:test";
import { loadMemory, saveToMemory, clearMemory } from "../ai/memory";
import type { MemoryConfig } from "../ai/memory";

// ─── Mock SQL ────────────────────────────────────────────────────────

function createMockSql() {
  const tables: Record<string, any[]> = {
    "system.ai_chats": [],
    "system.ai_messages": [],
  };

  const sql: any = {
    unsafe: async (query: string, params?: any[]) => {
      const q = query.trim().toLowerCase();

      // CREATE TABLE / CREATE INDEX — no-op
      if (q.startsWith("create")) return [];

      // INSERT INTO system.ai_chats (upsert)
      if (q.includes("system.ai_chats") && q.includes("insert")) {
        const existing = tables["system.ai_chats"].find((r: any) => r.id === params?.[0]);
        if (existing) {
          existing.updated_at = new Date().toISOString();
        } else {
          tables["system.ai_chats"].push({
            id: params?.[0],
            user_id: params?.[1],
            endpoint_id: params?.[2],
            title: "New Chat",
            visibility: "private",
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
        }
        return { count: 1 };
      }

      // UPDATE system.ai_chats
      if (q.includes("system.ai_chats") && q.includes("update")) {
        const chat = tables["system.ai_chats"].find((r: any) => r.id === params?.[params.length - 1]);
        if (chat) chat.updated_at = new Date().toISOString();
        return { count: chat ? 1 : 0 };
      }

      // INSERT INTO system.ai_messages
      if (q.includes("system.ai_messages") && q.includes("insert")) {
        if (params) {
          for (let i = 0; i < params.length; i += 4) {
            tables["system.ai_messages"].push({
              id: crypto.randomUUID(),
              chat_id: params[i],
              role: params[i + 1],
              parts: JSON.parse(params[i + 2]),
              metadata: params[i + 3] ? JSON.parse(params[i + 3]) : null,
              created_at: new Date().toISOString(),
            });
          }
        }
        return { count: params ? params.length / 4 : 0 };
      }

      // SELECT FROM system.ai_messages
      if (q.includes("system.ai_messages") && q.includes("select")) {
        const chatId = params?.[0];
        if (!chatId) return [];
        return tables["system.ai_messages"]
          .filter((r: any) => r.chat_id === chatId)
          .sort((a: any, b: any) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      }

      // DELETE FROM system.ai_chats (cascade deletes messages)
      if (q.includes("system.ai_chats") && q.includes("delete")) {
        const chatId = params?.[0];
        const before = tables["system.ai_chats"].length;
        tables["system.ai_messages"] = tables["system.ai_messages"].filter((r: any) => r.chat_id !== chatId);
        tables["system.ai_chats"] = tables["system.ai_chats"].filter((r: any) => r.id !== chatId);
        return { count: before - tables["system.ai_chats"].length };
      }

      return [];
    },
    _tables: tables,
  };

  return sql;
}

// ─── Helper ──────────────────────────────────────────────────────────

const defaultConfig = (overrides: Partial<MemoryConfig> = {}): MemoryConfig => ({
  mode: "session",
  sessionId: "conv-123",
  window: 20,
  maxTokens: 4000,
  ...overrides,
});

// ─── Tests ───────────────────────────────────────────────────────────

describe("Agent Memory — Chat + Messages (Vercel AI SDK pattern)", () => {
  let sql: any;

  beforeEach(() => {
    sql = createMockSql();
  });

  it("returns empty array when mode is none", async () => {
    const messages = await loadMemory(sql, defaultConfig({ mode: "none" }));
    expect(messages).toEqual([]);
  });

  it("returns empty array when no session_id in session mode", async () => {
    const messages = await loadMemory(sql, defaultConfig({ sessionId: undefined }));
    expect(messages).toEqual([]);
  });

  it("saves and loads messages with parts format", async () => {
    const config = defaultConfig();

    await saveToMemory(sql, config, [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there!" },
    ]);

    const messages = await loadMemory(sql, config);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toBe("Hello");
    expect(messages[0].parts).toEqual([{ type: "text", text: "Hello" }]);
    expect(messages[1].content).toBe("Hi there!");
  });

  it("creates a chat record on first save", async () => {
    const config = defaultConfig({ userId: "user-1", endpointId: "ep-1" });

    await saveToMemory(sql, config, [{ role: "user", content: "Hi" }]);

    const chats = sql._tables["system.ai_chats"];
    expect(chats).toHaveLength(1);
    expect(chats[0].user_id).toBe("user-1");
    expect(chats[0].endpoint_id).toBe("ep-1");
  });

  it("saves and loads in user mode", async () => {
    const config = defaultConfig({ mode: "user", userId: "user-456" });

    await saveToMemory(sql, config, [
      { role: "user", content: "Remember my name is Alice" },
      { role: "assistant", content: "Got it, Alice!" },
    ]);

    const messages = await loadMemory(sql, config);
    expect(messages).toHaveLength(2);
    expect(messages[0].content).toBe("Remember my name is Alice");
  });

  it("isolates sessions — different session_ids don't mix", async () => {
    const config1 = defaultConfig({ sessionId: "conv-A" });
    const config2 = defaultConfig({ sessionId: "conv-B" });

    await saveToMemory(sql, config1, [{ role: "user", content: "Session A" }]);
    await saveToMemory(sql, config2, [{ role: "user", content: "Session B" }]);

    expect(await loadMemory(sql, config1)).toHaveLength(1);
    expect(await loadMemory(sql, config2)).toHaveLength(1);
    expect((await loadMemory(sql, config1))[0].content).toBe("Session A");
    expect((await loadMemory(sql, config2))[0].content).toBe("Session B");
  });

  it("respects memory window — returns only last N messages", async () => {
    const config = defaultConfig({ sessionId: "conv-win", window: 3 });

    await saveToMemory(sql, config, [
      { role: "user", content: "msg 1" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "msg 2" },
      { role: "assistant", content: "reply 2" },
      { role: "user", content: "msg 3" },
      { role: "assistant", content: "reply 3" },
    ]);

    const messages = await loadMemory(sql, config);
    expect(messages).toHaveLength(3);
    expect(messages[0].content).toBe("reply 2");
    expect(messages[2].content).toBe("reply 3");
  });

  it("trims messages by maxTokens — drops oldest first", async () => {
    const config = defaultConfig({ sessionId: "conv-tok", window: 100, maxTokens: 40 });

    await saveToMemory(sql, config, [
      { role: "user", content: "a".repeat(100) },
      { role: "assistant", content: "b".repeat(100) },
      { role: "user", content: "c".repeat(100) },
      { role: "assistant", content: "d".repeat(40) },
    ]);

    const messages = await loadMemory(sql, config);
    expect(messages.length).toBeLessThanOrEqual(3);
    expect(messages[messages.length - 1].content).toBe("d".repeat(40));
  });

  it("clears chat and all its messages", async () => {
    const config = defaultConfig({ sessionId: "conv-del" });

    await saveToMemory(sql, config, [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi!" },
    ]);

    expect(await loadMemory(sql, config)).toHaveLength(2);
    await clearMemory(sql, config);
    expect(await loadMemory(sql, config)).toHaveLength(0);
    expect(sql._tables["system.ai_chats"]).toHaveLength(0);
  });

  it("handles multiple conversation turns", async () => {
    const config = defaultConfig({ sessionId: "conv-multi" });

    await saveToMemory(sql, config, [
      { role: "user", content: "What is 2+2?" },
      { role: "assistant", content: "4" },
    ]);

    await saveToMemory(sql, config, [
      { role: "user", content: "And 3+3?" },
      { role: "assistant", content: "6" },
    ]);

    const messages = await loadMemory(sql, config);
    expect(messages).toHaveLength(4);
    expect(messages[0].content).toBe("What is 2+2?");
    expect(messages[3].content).toBe("6");
  });

  it("does not save when mode is none", async () => {
    await saveToMemory(sql, defaultConfig({ mode: "none" }), [
      { role: "user", content: "Should not be saved" },
    ]);
    expect(sql._tables["system.ai_messages"]).toHaveLength(0);
  });

  it("preserves custom parts when provided", async () => {
    const config = defaultConfig();
    const customParts = [
      { type: "text", text: "Hello" },
      { type: "tool-call", toolName: "get_orders", args: {} },
    ];

    await saveToMemory(sql, config, [
      { role: "assistant", content: "Hello", parts: customParts },
    ]);

    const messages = await loadMemory(sql, config);
    expect(messages[0].parts).toEqual(customParts);
  });

  it("saves metadata (provider, model, tokens)", async () => {
    const config = defaultConfig();

    await saveToMemory(sql, config, [
      {
        role: "assistant",
        content: "Hi!",
        metadata: { provider: "openai", model: "gpt-4o", tokens: 150 },
      },
    ]);

    const saved = sql._tables["system.ai_messages"][0];
    expect(saved.metadata).toEqual({ provider: "openai", model: "gpt-4o", tokens: 150 });
  });
});
