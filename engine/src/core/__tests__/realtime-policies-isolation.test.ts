import { describe, expect, test, beforeEach } from "bun:test";
import { policiesTableExists, invalidatePolicyCache } from "../realtime-policies";

// RT-2: the policies existence cache must be keyed by PROJECT, not by the shared
// `sql` proxy object. Before the fix, two projects sharing the same proxy object
// (pool mode) leaked one project's "table exists / missing" verdict to the other.
function mockSql(tableExists: boolean) {
  return { unsafe: async (_q: string) => (tableExists ? [{ ok: 1 }] : []) };
}

describe("policiesTableExists tenant isolation (RT-2)", () => {
  beforeEach(() => invalidatePolicyCache()); // clears the existence caches too

  test("a 'missing' verdict for one project does not leak to another (same sql object)", async () => {
    // Project A: catalog says the table is MISSING -> cached missing[projA].
    expect(await policiesTableExists(mockSql(false), "projA")).toBe(false);

    // Project B (would share the same proxy object in pool mode): table PRESENT.
    // Must NOT be served projA's "missing" verdict.
    expect(await policiesTableExists(mockSql(true), "projB")).toBe(true);

    // Verdicts are independent and cached per project: even passing the opposite
    // mock, the per-project cache stands (no requery, no cross-contamination).
    expect(await policiesTableExists(mockSql(true), "projA")).toBe(false);
    expect(await policiesTableExists(mockSql(false), "projB")).toBe(true);
  });

  test("invalidatePolicyCache(project) clears a stale 'missing' verdict for recovery", async () => {
    expect(await policiesTableExists(mockSql(false), "projC")).toBe(false); // cached missing
    invalidatePolicyCache("projC"); // a policy-change NOTIFY implies the table now exists
    expect(await policiesTableExists(mockSql(true), "projC")).toBe(true); // re-queries -> present
  });
});
