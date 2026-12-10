import { describe, expect, test } from "bun:test";
import { loadMemory, saveToMemory } from "../ai/memory";

// Fake `sql` that routes by query text so we can assert the M5 ownership gate
// without a real database.
function makeSql(opts: { owner?: string | null; chatExists?: boolean }) {
  const calls: string[] = [];
  const sql: any = {
    unsafe: async (q: string) => {
      calls.push(q);
      if (q.includes("CREATE TABLE")) return [];
      if (q.includes("SELECT user_id FROM")) {
        return opts.chatExists === false ? [] : [{ user_id: opts.owner ?? null }];
      }
      if (q.includes("SELECT role, parts")) {
        return [{ role: "user", parts: [{ type: "text", text: "victim secret" }] }];
      }
      return { count: 1 };
    },
  };
  return { sql, calls };
}

const sessionCfg = (userId?: string) => ({
  mode: "session" as const,
  sessionId: "shared-session-1",
  userId,
  endpointId: "ep1",
  window: 20,
  maxTokens: 4000,
});

describe("agent memory isolation (M5)", () => {
  test("does NOT load a session chat owned by another user", async () => {
    const { sql, calls } = makeSql({ owner: "userA" });
    const msgs = await loadMemory(sql, sessionCfg("userB"));
    expect(msgs).toEqual([]);
    // Must never reach the message read for a foreign chat.
    expect(calls.some((q) => q.includes("SELECT role, parts"))).toBe(false);
  });

  test("loads a session chat owned by the same user", async () => {
    const { sql } = makeSql({ owner: "userA" });
    const msgs = await loadMemory(sql, sessionCfg("userA"));
    expect(msgs.length).toBeGreaterThan(0);
  });

  test("loads a brand-new session chat (claimed by the caller)", async () => {
    const { sql } = makeSql({ chatExists: false });
    const msgs = await loadMemory(sql, sessionCfg("userB"));
    expect(msgs.length).toBeGreaterThan(0);
  });

  test("ownerless/anonymous chat stays accessible by sessionId (no data loss)", async () => {
    const { sql } = makeSql({ owner: null });
    const msgs = await loadMemory(sql, sessionCfg("userB"));
    expect(msgs.length).toBeGreaterThan(0);
  });

  test("does NOT write into a session chat owned by another user", async () => {
    const { sql, calls } = makeSql({ owner: "userA" });
    await saveToMemory(sql, sessionCfg("userB"), [{ role: "user", content: "inject" }]);
    expect(calls.some((q) => q.includes("INSERT INTO system.ai_messages"))).toBe(false);
  });
});
