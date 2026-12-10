import { describe, expect, it } from "bun:test";
import { COMPUTE_DEFAULT_LIMITS } from "../contracts";
import { derivePlanComputeLimits, effectiveComputeLimits } from "../plan-limits";

const declaredDefaults = { ...COMPUTE_DEFAULT_LIMITS } as any;

describe("derivePlanComputeLimits", () => {
  it("scales CPU with capacity_weight and wall with the size's JS budget", () => {
    expect(derivePlanComputeLimits({ capacity_weight: 1, js_code_max_timeout_ms: 5000 }))
      .toEqual({ cpuHardMs: 250, cpuSoftMs: 250, wallTimeMs: 5000 });
    expect(derivePlanComputeLimits({ capacity_weight: 4, js_code_max_timeout_ms: 8000 }))
      .toEqual({ cpuHardMs: 1000, cpuSoftMs: 1000, wallTimeMs: 8000 });
    expect(derivePlanComputeLimits({ capacity_weight: 10, js_code_max_timeout_ms: 10000 }))
      .toEqual({ cpuHardMs: 2500, cpuSoftMs: 1000, wallTimeMs: 10000 });
    expect(derivePlanComputeLimits({ capacity_weight: 20, js_code_max_timeout_ms: 15000 }))
      .toEqual({ cpuHardMs: 5000, cpuSoftMs: 1000, wallTimeMs: 15000 });
    expect(derivePlanComputeLimits({ capacity_weight: 40, js_code_max_timeout_ms: 20000 }))
      .toEqual({ cpuHardMs: 10000, cpuSoftMs: 1000, wallTimeMs: 20000 });
  });

  it("returns undefined without a config and clamps degenerate inputs", () => {
    expect(derivePlanComputeLimits(undefined)).toBeUndefined();
    expect(derivePlanComputeLimits(null)).toBeUndefined();
    expect(derivePlanComputeLimits({ capacity_weight: 0, js_code_max_timeout_ms: 0 } as any))
      .toEqual({ cpuHardMs: 250, cpuSoftMs: 250, wallTimeMs: 5000 });
    expect(derivePlanComputeLimits({ capacity_weight: 10_000, js_code_max_timeout_ms: 9_999_999 } as any))
      .toEqual({ cpuHardMs: 30_000, cpuSoftMs: 1000, wallTimeMs: 600_000 });
  });
});

describe("effectiveComputeLimits", () => {
  it("a default declaration carries no author intent: the plan replaces it", () => {
    const eff = effectiveComputeLimits(declaredDefaults, {
      cpuHardMs: 5000,
      cpuSoftMs: 1000,
      wallTimeMs: 15000,
    });
    expect(eff.cpuHardMs).toBe(5000);
    expect(eff.cpuSoftMs).toBe(1000);
    expect(eff.wallTimeMs).toBe(15000);
    // The plan is silent on memory: the declaration stays.
    expect(eff.memoryMb).toBe(COMPUTE_DEFAULT_LIMITS.memoryMb);
    expect(eff.responseBytes).toBe(COMPUTE_DEFAULT_LIMITS.responseBytes);
  });

  it("the plan raises an explicit declaration but NEVER lowers it (2026-08-25 regression)", () => {
    // ppc-nightly: the node declared timeout_ms 30s (stored as wallTimeMs);
    // Medium's JS budget is 15s. Pre-Fase-1 the runtime granted 30s; a min()
    // here cut it to 15s and the nightly job died at 15.07s.
    const declared = { ...declaredDefaults, cpuHardMs: 2000, wallTimeMs: 30_000 };
    const eff = effectiveComputeLimits(declared, {
      cpuHardMs: 5000,
      cpuSoftMs: 1000,
      wallTimeMs: 15_000,
    });
    expect(eff.wallTimeMs).toBe(30_000); // keeps what it already had
    expect(eff.cpuHardMs).toBe(5000); // and the plan raises the CPU
    const nano = effectiveComputeLimits(declared, {
      cpuHardMs: 250,
      cpuSoftMs: 250,
      wallTimeMs: 5_000,
    });
    expect(nano.wallTimeMs).toBe(30_000); // a smaller plan never cuts either
    expect(nano.cpuHardMs).toBe(2000);
  });

  it("soft CPU never exceeds hard CPU, and no plan means the declaration", () => {
    const eff = effectiveComputeLimits(declaredDefaults, {
      cpuHardMs: 250,
      cpuSoftMs: 1000,
      wallTimeMs: 5000,
    });
    expect(eff.cpuSoftMs).toBeLessThanOrEqual(eff.cpuHardMs);
    expect(effectiveComputeLimits(declaredDefaults, undefined)).toEqual(declaredDefaults);
  });
});
