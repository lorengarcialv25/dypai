import { describe, expect, it } from "bun:test";
import { getEventLoopLag } from "../event-loop-lag";

describe("event-loop-lag probe", () => {
  it("exposes non-negative numeric lag samples", () => {
    const lag = getEventLoopLag();
    expect(typeof lag.lastMs).toBe("number");
    expect(typeof lag.maxMs).toBe("number");
    expect(lag.lastMs).toBeGreaterThanOrEqual(0);
    expect(lag.maxMs).toBeGreaterThanOrEqual(0);
    expect(lag.maxMs).toBeGreaterThanOrEqual(lag.lastMs);
  });

  it("records a spike after the loop is blocked", async () => {
    // Block the event loop synchronously for ~1.2s so the 1s probe fires late.
    const blockUntil = Date.now() + 1200;
    while (Date.now() < blockUntil) { /* busy-wait — intentional */ }
    // Give the probe a couple of ticks to sample the lag it just incurred.
    await new Promise((r) => setTimeout(r, 1100));
    expect(getEventLoopLag().maxMs).toBeGreaterThan(0);
  });
});
