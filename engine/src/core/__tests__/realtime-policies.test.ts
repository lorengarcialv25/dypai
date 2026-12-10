import { beforeEach, describe, expect, it } from "bun:test";

import {
  matchChannelPattern,
  resolvePlaceholders,
  checkTableSubscribe,
  checkChannelSubscribe,
  recordMatchesFilter,
  invalidatePolicyCache,
  ensurePoliciesSchema,
  policiesTableExists,
  POLICIES_MIGRATION_SQL,
  type RealtimePolicy,
} from "../realtime-policies";

// ───────────────────────────────────────────────────────────────────
// Mock SQL harness
// ───────────────────────────────────────────────────────────────────

interface MockSqlOptions {
  policies?: RealtimePolicy[];
  tableMissing?: boolean;
  eventTriggers?: boolean; // pretend we support EVENT TRIGGER
}

/**
 * Minimal postgres.js-style mock.
 * We intercept `sql.unsafe(query, params?)` and return hand-crafted results
 * based on simple regex matches against the query — enough for our module.
 */
function makeMockSql(opts: MockSqlOptions = {}) {
  let policies: RealtimePolicy[] = opts.policies ? [...opts.policies] : [];
  let tableMissing = !!opts.tableMissing;
  const migrationsRun: string[] = [];
  const notifies: string[] = [];

  const sql: any = {
    _state: { policies, tableMissing, migrationsRun, notifies },
    unsafe: async (query: string, params?: any[]) => {
      const q = query.trim();

      // Migration (installs schema)
      if (/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+system\.realtime_policies/i.test(q)) {
        migrationsRun.push(q);
        tableMissing = false;
        sql._state.tableMissing = false;
        // Simulate that the event trigger portion may fail if not supported
        if (!opts.eventTriggers && /CREATE\s+EVENT\s+TRIGGER/i.test(q)) {
          const e: any = new Error("permission denied to create event trigger");
          throw e;
        }
        return [];
      }

      // existence check
      if (/FROM\s+pg_catalog\.pg_class/i.test(q)) {
        return tableMissing ? [] : [{ "?column?": 1 }];
      }

      // SELECT policies list
      if (/FROM\s+system\.realtime_policies/i.test(q)) {
        return policies;
      }

      // filter evaluation (used in recordMatchesFilter complex path)
      if (/jsonb_to_record/i.test(q)) {
        // Very naive eval: return true (complex eval exercised elsewhere)
        return [{ pass: true }];
      }

      // set_config — ignore
      if (/set_config/i.test(q)) return [];

      return [];
    },
    begin: async (fn: (tx: any) => Promise<any>) => {
      return fn(sql);
    },
    listen: async (_channel: string, _cb: (p: string) => void) => {
      return {};
    },
  };

  return sql;
}

// ───────────────────────────────────────────────────────────────────
// matchChannelPattern
// ───────────────────────────────────────────────────────────────────

describe("matchChannelPattern", () => {
  it("exact match with no wildcard", () => {
    expect(matchChannelPattern("chat:42", "chat:42")).toEqual({ matched: true });
    expect(matchChannelPattern("chat:99", "chat:42").matched).toBe(false);
  });

  it("wildcard % captures the trailing segment", () => {
    const m = matchChannelPattern("chat:42", "chat:%");
    expect(m.matched).toBe(true);
    expect(m.param).toBe("42");
  });

  it("wildcard % in the middle captures correctly", () => {
    const m = matchChannelPattern("room-xyz-stream", "room-%-stream");
    expect(m.matched).toBe(true);
    expect(m.param).toBe("xyz");
  });

  it("no match when prefix differs", () => {
    expect(matchChannelPattern("other:42", "chat:%").matched).toBe(false);
  });
});

// ───────────────────────────────────────────────────────────────────
// resolvePlaceholders
// ───────────────────────────────────────────────────────────────────

describe("resolvePlaceholders", () => {
  it("substitutes user/role/channel placeholders", () => {
    const out = resolvePlaceholders(
      "user_id = ${current_user_id} AND role = ${current_user_role} AND c = ${channel_param}",
      { userId: "u1", role: "admin", channelParam: "42" },
    );
    expect(out).toContain("'u1'");
    expect(out).toContain("'admin'");
    expect(out).toContain("'42'");
  });

  it("escapes single quotes in values", () => {
    const out = resolvePlaceholders("user_id = ${current_user_id}", { userId: "o'brien", role: "a" });
    expect(out).toContain("'o''brien'");
  });

  it("returns null for null filter", () => {
    expect(resolvePlaceholders(null, { userId: "x", role: "y" })).toBeNull();
  });
});

// ───────────────────────────────────────────────────────────────────
// checkTableSubscribe
// ───────────────────────────────────────────────────────────────────

describe("checkTableSubscribe", () => {
  beforeEach(() => invalidatePolicyCache());

  it("denies when policies table is missing", async () => {
    const sql = makeMockSql({ tableMissing: true });
    const result = await checkTableSubscribe(sql, "orders", { userId: "u", role: "authenticated" });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("POLICIES_TABLE_MISSING");
  });

  it("denies undeclared tables", async () => {
    const sql = makeMockSql({ policies: [] });
    const result = await checkTableSubscribe(sql, "orders", { userId: "u", role: "authenticated" });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toMatch(/No realtime policy defined/);
  });

  it("allows when policy matches user role", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "table",
          target_name: "orders",
          subscribe_filter: "user_id = ${current_user_id}",
          events: null,
          required_role: null,
          auth_required: true,
        },
      ],
    });
    const result = await checkTableSubscribe(sql, "orders", { userId: "u1", role: "authenticated" });
    expect(result.allowed).toBe(true);
    if (result.allowed) {
      expect(result.resolvedFilter).toContain("'u1'");
    }
  });

  it("denies when required_role doesn't match", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "table",
          target_name: "admin_logs",
          subscribe_filter: null,
          events: null,
          required_role: "admin",
          auth_required: true,
        },
      ],
    });
    const result = await checkTableSubscribe(sql, "admin_logs", { userId: "u1", role: "authenticated" });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toMatch(/'admin' required/);
  });

  it("allows when required_role matches", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "table",
          target_name: "admin_logs",
          subscribe_filter: null,
          events: null,
          required_role: "admin",
          auth_required: true,
        },
      ],
    });
    const result = await checkTableSubscribe(sql, "admin_logs", { userId: "u1", role: "admin" });
    expect(result.allowed).toBe(true);
  });

  it("denies anonymous user when auth_required=true", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "table",
          target_name: "events",
          subscribe_filter: null,
          events: null,
          required_role: null,
          auth_required: true,
        },
      ],
    });
    const result = await checkTableSubscribe(sql, "events", { userId: "anonymous", role: "anon" });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toMatch(/Authentication required/);
  });

  it("allows anonymous when auth_required=false", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "table",
          target_name: "public_feed",
          subscribe_filter: null,
          events: null,
          required_role: null,
          auth_required: false,
        },
      ],
    });
    const result = await checkTableSubscribe(sql, "public_feed", { userId: "anonymous", role: "anon" });
    expect(result.allowed).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────
// checkChannelSubscribe
// ───────────────────────────────────────────────────────────────────

describe("checkChannelSubscribe", () => {
  beforeEach(() => invalidatePolicyCache());

  it("matches wildcard pattern and exposes channelParam in filter", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "channel",
          target_name: "chat:%",
          subscribe_filter: "room_id = ${channel_param}",
          events: null,
          required_role: null,
          auth_required: true,
        },
      ],
    });
    const result = await checkChannelSubscribe(sql, "chat:42", { userId: "u1", role: "authenticated" });
    expect(result.allowed).toBe(true);
    if (result.allowed) {
      expect(result.channelParam).toBe("42");
      expect(result.resolvedFilter).toContain("'42'");
    }
  });

  it("rejects unmatched channels", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "channel",
          target_name: "chat:%",
          subscribe_filter: null,
          events: null,
          required_role: null,
          auth_required: true,
        },
      ],
    });
    const result = await checkChannelSubscribe(sql, "other:1", { userId: "u1", role: "authenticated" });
    expect(result.allowed).toBe(false);
  });

  it("first-match-wins across patterns", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "channel",
          target_name: "chat:admin",
          subscribe_filter: null,
          events: null,
          required_role: "admin",
          auth_required: true,
        },
        {
          id: "p2",
          target_type: "channel",
          target_name: "chat:%",
          subscribe_filter: null,
          events: null,
          required_role: null,
          auth_required: true,
        },
      ],
    });
    // chat:admin matches p1 first → requires admin role
    const r1 = await checkChannelSubscribe(sql, "chat:admin", { userId: "u", role: "authenticated" });
    expect(r1.allowed).toBe(false);
    const r2 = await checkChannelSubscribe(sql, "chat:foo", { userId: "u", role: "authenticated" });
    expect(r2.allowed).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────
// recordMatchesFilter — simple in-memory fast path
// ───────────────────────────────────────────────────────────────────

describe("recordMatchesFilter (simple path)", () => {
  const sql = makeMockSql();

  it("returns true when no filter", async () => {
    const ok = await recordMatchesFilter(sql, null, { userId: "u", role: "a" }, { user_id: "u" });
    expect(ok).toBe(true);
  });

  it("matches equality with ${current_user_id}", async () => {
    const ok = await recordMatchesFilter(
      sql,
      "user_id = ${current_user_id}",
      { userId: "u1", role: "a" },
      { user_id: "u1", title: "hi" },
    );
    expect(ok).toBe(true);
  });

  it("rejects when row.user_id != current_user_id", async () => {
    const ok = await recordMatchesFilter(
      sql,
      "user_id = ${current_user_id}",
      { userId: "u1", role: "a" },
      { user_id: "u2" },
    );
    expect(ok).toBe(false);
  });

  it("supports AND-joined equality", async () => {
    const ok = await recordMatchesFilter(
      sql,
      "user_id = ${current_user_id} AND org_id = 'org-42'",
      { userId: "u1", role: "a" },
      { user_id: "u1", org_id: "org-42" },
    );
    expect(ok).toBe(true);

    const bad = await recordMatchesFilter(
      sql,
      "user_id = ${current_user_id} AND org_id = 'org-42'",
      { userId: "u1", role: "a" },
      { user_id: "u1", org_id: "other" },
    );
    expect(bad).toBe(false);
  });
});

// ───────────────────────────────────────────────────────────────────
// cache invalidation
// ───────────────────────────────────────────────────────────────────

describe("policy cache invalidation", () => {
  beforeEach(() => invalidatePolicyCache());

  it("re-loads after invalidation", async () => {
    const sql = makeMockSql({
      policies: [
        {
          id: "p1",
          target_type: "table",
          target_name: "orders",
          subscribe_filter: null,
          events: null,
          required_role: "admin",
          auth_required: true,
        },
      ],
    });

    // First check: admin required
    const r1 = await checkTableSubscribe(sql, "orders", { userId: "u1", role: "authenticated" });
    expect(r1.allowed).toBe(false);

    // Mutate the backing policies list and invalidate cache
    sql._state.policies.length = 0;
    sql._state.policies.push({
      id: "p1",
      target_type: "table",
      target_name: "orders",
      subscribe_filter: null,
      events: null,
      required_role: null,
      auth_required: true,
    });
    invalidatePolicyCache();

    // Now should allow
    const r2 = await checkTableSubscribe(sql, "orders", { userId: "u1", role: "authenticated" });
    expect(r2.allowed).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────
// Migration SQL shape
// ───────────────────────────────────────────────────────────────────

describe("POLICIES_MIGRATION_SQL", () => {
  it("contains the table definition and event trigger", () => {
    expect(POLICIES_MIGRATION_SQL).toContain("system.realtime_policies");
    expect(POLICIES_MIGRATION_SQL).toContain("CREATE EVENT TRIGGER");
    expect(POLICIES_MIGRATION_SQL).toContain("_dypai_realtime_default_policy_trigger");
    expect(POLICIES_MIGRATION_SQL).toContain("pg_notify('realtime_policies_changed'");
    // Default policy is deny-safe: admin role required
    expect(POLICIES_MIGRATION_SQL).toContain("'admin'");
  });
});

// ───────────────────────────────────────────────────────────────────
// policiesTableExists
// ───────────────────────────────────────────────────────────────────

describe("policiesTableExists + ensurePoliciesSchema", () => {
  it("reports missing table before migration, exists after", async () => {
    const sql = makeMockSql({ tableMissing: true, eventTriggers: true });
    // Unique project key so the existence cache (keyed by project, RT-2) is
    // isolated from other tests sharing the ALS-less default key.
    expect(await policiesTableExists(sql, "pte-exists")).toBe(false);

    const ok = await ensurePoliciesSchema(sql, "pte-exists");
    expect(ok).toBe(true);
    expect(await policiesTableExists(sql, "pte-exists")).toBe(true);
  });

  it("falls back to soft migration when event trigger creation fails", async () => {
    const sql = makeMockSql({ tableMissing: true, eventTriggers: false });
    const ok = await ensurePoliciesSchema(sql, "pte-soft");
    expect(ok).toBe(true);
  });
});
