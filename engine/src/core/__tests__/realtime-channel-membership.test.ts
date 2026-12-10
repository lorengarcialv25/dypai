import { describe, expect, test } from "bun:test";
import { canReadChannel } from "../realtime";

// RT-1: realtime chat must be authorized by CHANNEL MEMBERSHIP (mirroring the
// REST channel layer), not by sender identity. canReadChannel is the gate the
// channel_messages subscribe path uses. Mock the project-scoped sql tagged-template.
function mkSql(channels: Map<string, { type: string }>, members: Set<string>) {
  return (strings: TemplateStringsArray, ...vals: any[]) => {
    const q = strings.join(" ? ");
    if (q.includes("FROM system.channels")) {
      const ch = channels.get(String(vals[0]));
      return Promise.resolve(ch ? [ch] : []);
    }
    if (q.includes("FROM system.channel_members")) {
      return Promise.resolve(members.has(`${String(vals[0])}:${String(vals[1])}`) ? [{ ok: 1 }] : []);
    }
    return Promise.resolve([]);
  };
}

describe("canReadChannel — realtime chat membership (RT-1)", () => {
  const channels = new Map([
    ["pub", { type: "public" }],
    ["priv", { type: "private" }],
  ]);
  const members = new Set(["priv:alice"]);
  const sql = mkSql(channels, members);

  test("public channel is readable by any authenticated user (no membership needed)", async () => {
    expect(await canReadChannel(sql, "pub", "anyone")).toBe(true);
  });

  test("private channel is readable by a member", async () => {
    expect(await canReadChannel(sql, "priv", "alice")).toBe(true);
  });

  test("private channel is NOT readable by a non-member (the RT-1 fix)", async () => {
    expect(await canReadChannel(sql, "priv", "bob")).toBe(false);
  });

  test("unknown channel is denied", async () => {
    expect(await canReadChannel(sql, "ghost", "alice")).toBe(false);
  });

  test("fails closed when the query throws", async () => {
    const boom = (() => { throw new Error("db down"); }) as any;
    expect(await canReadChannel(boom, "pub", "alice")).toBe(false);
  });
});
