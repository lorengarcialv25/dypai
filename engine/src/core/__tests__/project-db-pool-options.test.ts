import { describe, expect, it } from "bun:test";
import { buildProjectPoolOptions } from "../project-db";

// Regression for the production outage where statement_timeout was sent as a
// Postgres startup parameter via postgres.js `connection: {...}`. pgbouncer in
// transaction-pooling mode rejected it with
//   08P01 unsupported startup parameter: statement_timeout
// and every project DB pool failed to open. The per-statement cap must NEVER be
// a connection/startup option — it belongs at the role level.
// Only these postgres.js options are safe to send for a pooled project DB.
// Crucially this EXCLUDES `connection` and `options`, the two vectors that pass
// Postgres *startup parameters* — pgbouncer rejects unknown ones with 08P01 and
// the pool fails to open. Any new key must be added here deliberately, with a
// review that it is not a startup-param vector.
const ALLOWED_POOL_OPTION_KEYS = new Set(["max", "idle_timeout", "connect_timeout", "prepare"]);

describe("buildProjectPoolOptions", () => {
  for (const transactionPooled of [true, false]) {
    it(`only emits allowlisted, non-startup-param options (transactionPooled=${transactionPooled})`, () => {
      const opts = buildProjectPoolOptions({ transactionPooled });
      // No startup-parameter vectors — this is the exact class that caused 08P01.
      expect(opts).not.toHaveProperty("connection");
      expect(opts).not.toHaveProperty("options");
      expect(JSON.stringify(opts)).not.toContain("statement_timeout");
      // Every key must be on the reviewed allowlist.
      for (const key of Object.keys(opts)) {
        expect(ALLOWED_POOL_OPTION_KEYS.has(key)).toBe(true);
      }
    });
  }

  it("keeps the core pool sizing options", () => {
    const opts = buildProjectPoolOptions({ transactionPooled: false });
    expect(typeof opts.max).toBe("number");
    expect(opts.idle_timeout).toBe(30);
    expect(opts.connect_timeout).toBe(10);
  });

  it("disables prepared statements only when routed through the transaction pooler", () => {
    expect(buildProjectPoolOptions({ transactionPooled: true }).prepare).toBe(false);
    expect(buildProjectPoolOptions({ transactionPooled: false }).prepare).toBeUndefined();
  });
});
