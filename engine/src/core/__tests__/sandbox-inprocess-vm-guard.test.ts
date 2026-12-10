import { describe, it, expect } from "bun:test";
import { inProcessVmDecision, assertInProcessVmAllowed } from "../sandbox";

/**
 * The in-process VM guard.
 *
 * `node:vm` is realm isolation, not a security boundary, and the pool engine
 * process holds PLATFORM_ENCRYPTION_KEY and CONFIG_DATABASE_URL. An escape
 * there reaches every tenant's secrets, not just the calling project's, which
 * is why the guard keys on the process instead of on the request: routing
 * already sends pool traffic elsewhere, but routing decides from a context that
 * a future trigger could arrive without.
 *
 * The rule is tested through `inProcessVmDecision` rather than by mocking the
 * config module: `mock.module` over a core module has already leaked into
 * unrelated test files in CI once, and this guard is not worth a second
 * outbreak.
 */
describe("in-process VM guard", () => {
  it("stays out of the way of dedicated, single-tenant engines", () => {
    // A dedicated engine serves one tenant, so the legacy VM is sanctioned
    // there and no mode should interfere with it.
    for (const mode of ["off", "shadow", "enforce"] as const) {
      expect(inProcessVmDecision(mode, false)).toBe("allow");
    }
  });

  it("does nothing in pool mode while the guard is off", () => {
    expect(inProcessVmDecision("off", true)).toBe("allow");
  });

  it("records but still runs in shadow, so the rollout can prove enforce is a no-op", () => {
    expect(inProcessVmDecision("shadow", true)).toBe("record");
  });

  it("fails closed in pool mode once enforcing", () => {
    expect(inProcessVmDecision("enforce", true)).toBe("block");
  });

  it("is reachable from the sandbox and does not throw under the shipped default", () => {
    // The default is "off" precisely so CI — which has no PROJECT_ID and so
    // reads itself as pool mode — is not flooded with alarms that mean nothing.
    // If this ever starts throwing, the default changed and every VM-path test
    // in the suite is about to fail for a reason unrelated to its subject.
    expect(() => assertInProcessVmAllowed()).not.toThrow();
  });
});
