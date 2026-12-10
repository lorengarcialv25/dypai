import { beforeEach, describe, expect, it } from "bun:test";
import {
  emitManagedAICapacityEvent,
  managedAICapacityUnits,
  resetManagedAICapacityLedgerCache,
} from "../ai/managed";

/**
 * Managed AI is charged inside the engine, straight into platform_credit_events,
 * without ever going through the control-plane API. That is why it never showed
 * up in monthly_capacity_events: emit_from_platform_credit() lives in the API.
 *
 * These pin the two things that matter: the rating has to match the API's
 * rating.v1 to the unit, and the emit must never be able to break the node.
 */

function fakeDb(opts: { hasTable?: boolean; onInsert?: (sql: string, values: any[]) => void } = {}) {
  const { hasTable = true, onInsert } = opts;
  const calls: string[] = [];
  const db: any = (strings: TemplateStringsArray, ..._values: any[]) => {
    const sql = strings.join("?");
    calls.push(sql);
    if (sql.includes("to_regclass")) {
      return Promise.resolve([{ tbl: hasTable ? "monthly_capacity_events" : null }]);
    }
    if (sql.includes("INSERT INTO public.monthly_capacity_events")) {
      onInsert?.(sql, _values);
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  };
  db.json = (value: any) => value;
  db.calls = calls;
  return db;
}

const policy: any = {
  organizationId: "11111111-1111-1111-1111-111111111111",
  projectId: "22222222-2222-2222-2222-222222222222",
  verticalSlug: null,
  draftMode: false,
};
const usage: any = {
  totalTokens: 1500,
  inputTokens: 1000,
  outputTokens: 500,
  provider: "openrouter",
  model: "anthropic/claude-sonnet-5",
  openrouterCostUsd: 0.05,
  ctx: { context: { currentUser: {} }, step: { id: "node-1" } },
};

describe("managedAICapacityUnits", () => {
  it("matches the API's rating.v1: usd -> eur at 0.92, 10.000 units per euro", () => {
    // 0.05 USD * 0.92 = 0.046 EUR -> 460 units
    expect(managedAICapacityUnits(0.05)).toBe(460);
    // 1 USD * 0.92 = 0.92 EUR -> 9200 units
    expect(managedAICapacityUnits(1)).toBe(9200);
  });

  it("rounds half-up like the API does", () => {
    // 0.00005 USD * 0.92 = 0.000046 -> quantized to 0.0000 -> 0 units
    expect(managedAICapacityUnits(0.00005)).toBe(0);
    // 0.0001 USD * 0.92 = 0.000092 -> quantized to 0.0001 -> 1 unit
    expect(managedAICapacityUnits(0.0001)).toBe(1);
  });

  it("never invents usage from a missing or negative cost", () => {
    expect(managedAICapacityUnits(0)).toBe(0);
    expect(managedAICapacityUnits(-1)).toBe(0);
    expect(managedAICapacityUnits(NaN)).toBe(0);
    expect(managedAICapacityUnits(Infinity)).toBe(0);
  });
});

describe("emitManagedAICapacityEvent", () => {
  // The availability cache lives for 5 minutes and is module-level, so without
  // this the second case would silently reuse the first case's answer.
  beforeEach(() => resetManagedAICapacityLedgerCache());

  it("writes one capacity row for a real charge", async () => {
    let inserted = "";
    const db = fakeDb({ onInsert: (sql) => { inserted = sql; } });
    await emitManagedAICapacityEvent(db, policy, usage, "managed_ai:exec-1:node-1", 0.05);
    expect(inserted).toContain("INSERT INTO public.monthly_capacity_events");
    expect(inserted).toContain("ON CONFLICT (organization_id, idempotency_key) DO NOTHING");
  });

  it("does nothing when there is no charge to report", async () => {
    const db = fakeDb();
    await emitManagedAICapacityEvent(db, policy, usage, "k", 0);
    expect(db.calls.some((c: string) => c.includes("INSERT"))).toBe(false);
  });

  it("still records a call too cheap to rate", async () => {
    // The first real managed-AI call after this shipped cost 0.000054 USD,
    // which rounds to zero capacity units. The row has to exist anyway: a
    // published app makes many small calls and they only add up if each one is
    // written down with its euro cost.
    let inserted = "";
    const db = fakeDb({ onInsert: (sql) => { inserted = sql; } });
    expect(managedAICapacityUnits(0.000054)).toBe(0);
    await emitManagedAICapacityEvent(db, policy, usage, "tiny", 0.000054);
    expect(inserted).toContain("INSERT INTO public.monthly_capacity_events");
  });

  it("ignores a cost that is not a number", async () => {
    const db = fakeDb();
    await emitManagedAICapacityEvent(db, policy, usage, "k", NaN);
    await emitManagedAICapacityEvent(db, policy, usage, "k", -1);
    expect(db.calls.some((c: string) => c.includes("INSERT"))).toBe(false);
  });

  it("does nothing without an organization or an idempotency key", async () => {
    const db = fakeDb();
    await emitManagedAICapacityEvent(db, { ...policy, organizationId: null }, usage, "k", 0.05);
    await emitManagedAICapacityEvent(db, policy, usage, null, 0.05);
    expect(db.calls.some((c: string) => c.includes("INSERT"))).toBe(false);
  });

  it("stays quiet on a deployment whose database has no ledger yet", async () => {
    const db = fakeDb({ hasTable: false });
    await emitManagedAICapacityEvent(db, policy, usage, "k", 0.05);
    expect(db.calls.some((c: string) => c.includes("INSERT"))).toBe(false);
  });

  it("prefixes the key with credit: so both sides dedupe against each other", async () => {
    let values: any[] = [];
    const db: any = (strings: TemplateStringsArray, ...vals: any[]) => {
      const sql = strings.join("?");
      if (sql.includes("to_regclass")) return Promise.resolve([{ tbl: "monthly_capacity_events" }]);
      if (sql.includes("INSERT")) values = vals;
      return Promise.resolve([]);
    };
    db.json = (v: any) => v;
    await emitManagedAICapacityEvent(db, policy, usage, "managed_ai:exec-1", 0.05);
    expect(values).toContain("credit:managed_ai:exec-1");
  });

  it("keeps ordinary app AI billable", async () => {
    let values: any[] = [];
    const db = fakeDb({ onInsert: (_sql, bound) => { values = bound; } });
    await emitManagedAICapacityEvent(db, policy, usage, "ordinary", 0.05, "creator_wallet");
    expect(values).toContain("billable");
    expect(values).not.toContain("non_billable");
  });

  it("records included vertical cost without consuming customer capacity", async () => {
    let values: any[] = [];
    const db = fakeDb({ onInsert: (_sql, bound) => { values = bound; } });
    await emitManagedAICapacityEvent(
      db,
      { ...policy, verticalSlug: "dytrainer" },
      usage,
      "included",
      0.05,
      "vertical_included",
    );
    expect(values).toContain("non_billable");
    expect(values).toContain(0.046);
  });
});
