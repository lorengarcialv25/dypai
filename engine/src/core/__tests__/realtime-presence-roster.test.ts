import { describe, expect, test } from "bun:test";
import { groupPresence, presenceRosterFromRedis } from "../realtime";

// RT-4: the presence snapshot a joining client receives must reflect ALL pods,
// built from the shared Redis hash — not just the local pod's in-memory entries.
describe("groupPresence", () => {
  test("groups entries by userId (multi-tab → multiple entries per user)", () => {
    const r = groupPresence([
      { userId: "a", presenceRef: "a:1" },
      { userId: "a", presenceRef: "a:2" },
      { userId: "b", presenceRef: "b:1" },
    ]);
    expect(r.a).toHaveLength(2);
    expect(r.b).toHaveLength(1);
  });
});

describe("presenceRosterFromRedis (RT-4 cross-pod roster)", () => {
  test("includes entries from OTHER pods (Redis), not just the local fallback", async () => {
    // Redis hash holds pod A's entry (a:1) AND pod B's entry (b:1); locally we
    // only know about a:1. The roster must contain both users.
    const redis = {
      hgetall: async (_k: string) => ({
        "a:1": JSON.stringify({ userId: "a", presenceRef: "a:1" }),
        "b:1": JSON.stringify({ userId: "b", presenceRef: "b:1" }),
      }),
    };
    const roster = await presenceRosterFromRedis(redis, "proj-chat", [{ userId: "a", presenceRef: "a:1" }]);
    expect(Object.keys(roster).sort()).toEqual(["a", "b"]);
    expect(roster.b[0].presenceRef).toBe("b:1");
  });

  test("falls back to local entries when Redis is unavailable", async () => {
    const redis = { hgetall: async () => { throw new Error("redis down"); } };
    const roster = await presenceRosterFromRedis(redis, "proj-chat", [{ userId: "a", presenceRef: "a:1" }]);
    expect(roster.a).toHaveLength(1);
  });

  test("falls back to local when the Redis hash is empty", async () => {
    const redis = { hgetall: async () => ({}) };
    const roster = await presenceRosterFromRedis(redis, "proj-chat", [{ userId: "a", presenceRef: "a:1" }]);
    expect(roster.a).toHaveLength(1);
  });
});
