import { describe, expect, it } from "bun:test";
import { resolveHttpTimeoutMs } from "../http-request";

describe("http_request timeout cap (capacity Fase 1)", () => {
  it("caps the external wait at the size's workflow budget", () => {
    expect(resolveHttpTimeoutMs(120_000, 60)).toBe(60_000); // Nano asks 2min → 60s
    expect(resolveHttpTimeoutMs(undefined, 60)).toBe(30_000); // default fits under
    expect(resolveHttpTimeoutMs(90_000, 120)).toBe(90_000); // Medium: fits
    // Legacy rows with tiny timeouts keep the 60s orchestrator floor: a call
    // that worked under the floor must keep working.
    expect(resolveHttpTimeoutMs(90_000, 20)).toBe(60_000);
    expect(resolveHttpTimeoutMs(45_000, 20)).toBe(45_000);
  });

  it("keeps legacy behaviour without a plan, and the absolute caps hold", () => {
    expect(resolveHttpTimeoutMs(300_000, undefined)).toBe(120_000);
    expect(resolveHttpTimeoutMs(10, 600)).toBe(1_000);
    expect(resolveHttpTimeoutMs(300_000, 600)).toBe(120_000); // 120s absolute
  });
});
