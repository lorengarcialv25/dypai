import { describe, expect, it } from "bun:test";
import { buildGateTelemetry } from "../gate-telemetry";

describe("buildGateTelemetry", () => {
  it("keeps Phase 1 admission timing even when work accounting is off", () => {
    expect(buildGateTelemetry({
      mode: "off",
      kind: "conc",
      inherited: false,
      acquired: true,
      waitMs: 12.6,
      admitLatencyMs: 1.4,
      queued: true,
    })).toEqual({
      mode: "off",
      kind: "conc",
      inherited: false,
      acquired: true,
      admitLatencyMs: 1,
      queueWaitMs: 13,
      queued: true,
    });
  });

  it("marks inherited children and retains Phase 2 work metrics", () => {
    expect(buildGateTelemetry({
      mode: "enforce",
      kind: "live",
      inherited: true,
      acquired: false,
      waitMs: 0,
      admitLatencyMs: 0,
      queued: false,
      operationMetrics: { yields: 2, workWaitMs: 41, shadowOverLimit: 0 },
    })).toMatchObject({
      inherited: true,
      acquired: false,
      admitLatencyMs: 0,
      queueWaitMs: 0,
      queued: false,
      yields: 2,
      workWaitMs: 41,
    });
  });
});
