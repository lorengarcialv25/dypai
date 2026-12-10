/**
 * Regression: the dypai_auth admin operations still called GoTrue
 * (`gotrueAdminRequest` → settings.GOTRUE_URL). Auth moved to better-auth and
 * no GoTrue service is deployed, so GOTRUE_URL fell back to localhost:9999 and
 * every call died with "Unable to connect". 20 projects — every dytrainer app —
 * had assign-admin-role / assign-client-role / assign-coach-role broken.
 *
 * These operations must now read and write auth."user" in the project DB.
 */
import { describe, expect, it } from "bun:test";
import { DypaiAuthNode, parseBanDurationHours } from "../dypai-auth/index";

const USER_ROW = {
  id: "user-1",
  email: "coach@example.com",
  name: "Coach",
  role: "coach",
  metadata: JSON.stringify({ phone: "600" }),
  emailVerified: true,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-26T00:00:00Z",
  banned: false,
  banReason: null,
  banExpires: null,
};

/** Minimal tagged-template stub that records the SQL it was handed. */
function sqlStub(rows: any[]) {
  const calls: Array<{ text: string; values: any[] }> = [];
  const fn = (strings: TemplateStringsArray, ...values: any[]) => {
    calls.push({ text: strings.join("?"), values });
    return Promise.resolve(rows);
  };
  return { fn, calls };
}

function ctxFor(input: Record<string, any>, rows: any[], currentUserId = "user-1") {
  const { fn, calls } = sqlStub(rows);
  return {
    ctx: {
      input,
      sql: fn,
      context: { currentUser: { id: currentUserId } },
    } as any,
    calls,
  };
}

describe("dypai_auth — better-auth backing store", () => {
  it("assign_role writes auth.\"user\".role and never touches GoTrue", async () => {
    const { ctx, calls } = ctxFor(
      { operation: "assign_role", user_id: "user-1", role: "client" },
      [{ ...USER_ROW, role: "client" }],
    );

    const result: any = await DypaiAuthNode.run(ctx);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain('auth."user"');
    expect(calls[0]!.text).toContain("SET role");
    expect(calls[0]!.values).toContain("client");
    expect(result.role).toBe("client");
    expect(result.app_metadata.role).toBe("client");
  });

  it("assign_role fails loudly when the user does not exist", async () => {
    const { ctx } = ctxFor(
      { operation: "assign_role", user_id: "ghost", role: "client" },
      [],
    );
    await expect(DypaiAuthNode.run(ctx)).rejects.toThrow(/User not found/);
  });

  it("get_user maps the better-auth row onto the response contract", async () => {
    const { ctx } = ctxFor({ operation: "get_user", user_id: "user-1" }, [USER_ROW]);
    const result: any = await DypaiAuthNode.run(ctx);

    expect(result.id).toBe("user-1");
    expect(result.email).toBe("coach@example.com");
    expect(result.role).toBe("coach");
    expect(result.user_metadata.phone).toBe("600");
    expect(result.banned_until).toBeNull();
  });

  it("get_current_user still refuses anonymous callers", async () => {
    const { ctx } = ctxFor({ operation: "get_current_user" }, [USER_ROW], "anonymous");
    await expect(DypaiAuthNode.run(ctx)).rejects.toThrow(/No authenticated user/);
  });

  it("update_metadata merges instead of replacing", async () => {
    const { ctx, calls } = ctxFor(
      { operation: "update_metadata", user_id: "user-1", metadata: { city: "Madrid" } },
      [USER_ROW],
    );
    await DypaiAuthNode.run(ctx);

    // First call reads the current row, second writes the merge.
    expect(calls).toHaveLength(2);
    const written = JSON.parse(calls[1]!.values[0]);
    expect(written).toEqual({ phone: "600", city: "Madrid" });
  });

  it("ban_user marks banned and unban_user clears it", async () => {
    const banned = ctxFor(
      { operation: "ban_user", user_id: "user-1", ban_duration: "24h" },
      [{ ...USER_ROW, banned: true, banExpires: "2026-07-27T00:00:00Z" }],
    );
    const bannedResult: any = await DypaiAuthNode.run(banned.ctx);
    expect(banned.calls[0]!.text).toContain("SET banned");
    expect(bannedResult.banned_until).toBe("2026-07-27T00:00:00Z");

    const cleared = ctxFor({ operation: "unban_user", user_id: "user-1" }, [USER_ROW]);
    const clearedResult: any = await DypaiAuthNode.run(cleared.ctx);
    expect(clearedResult.banned_until).toBeNull();
  });
});

describe("parseBanDurationHours", () => {
  it("maps legacy GoTrue durations, treating the 100-year sentinel as permanent", () => {
    expect(parseBanDurationHours("24h")).toBe(24);
    expect(parseBanDurationHours("30m")).toBe(0.5);
    expect(parseBanDurationHours("876000h")).toBeNull(); // permanent
    expect(parseBanDurationHours(undefined)).toBeNull();
    expect(parseBanDurationHours("garbage")).toBeNull();
  });
});
