import { describe, expect, it } from "bun:test";
import { gateOwnershipStorage, isGateOwned, markGateOwned } from "../gate-context";

describe("gate ownership context (capacity Fase 1)", () => {
  it("children inside the same async tree see the parent's slot", async () => {
    await gateOwnershipStorage.run(new Set<string>(), async () => {
      expect(isGateOwned("p1")).toBe(false);
      const release = markGateOwned("p1");
      expect(isGateOwned("p1")).toBe(true);
      await Promise.resolve().then(() => {
        // A child continuation (what dypai.run / agent tools are) inherits the
        // mark and must NOT re-acquire the same project's slot.
        expect(isGateOwned("p1")).toBe(true);
        expect(isGateOwned("p2")).toBe(false);
      });
      release();
      expect(isGateOwned("p1")).toBe(false);
    });
  });

  it("outside a seeded context it degrades safely: no mark, no throw", () => {
    const release = markGateOwned("unseeded");
    // No store → today's behaviour (children re-acquire). Never throws.
    expect(isGateOwned("unseeded")).toBe(false);
    release();
    expect(isGateOwned("unseeded")).toBe(false);
  });
});
