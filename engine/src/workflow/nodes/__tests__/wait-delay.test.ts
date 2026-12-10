import { describe, it, expect } from "bun:test";
import { WaitDelayNode } from "../wait-delay";
import { mockContext } from "./helpers";

describe("Wait/Delay Node", () => {
  describe("delay operation", () => {
    it("waits for specified milliseconds", async () => {
      const start = Date.now();
      const ctx = mockContext({ operation: "delay", duration: 50, unit: "ms" });
      await WaitDelayNode.run(ctx);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(40); // allow small variance
    });

    it("cancels an active delay when its parent execution aborts", async () => {
      const controller = new AbortController();
      const ctx = mockContext({ operation: "delay", duration: 10_000, unit: "ms" });
      ctx.abortSignal = controller.signal;

      const startedAt = Date.now();
      const pending = WaitDelayNode.run(ctx);
      setTimeout(() => controller.abort(new Error("parent execution timed out")), 20);

      await expect(pending).rejects.toThrow("parent execution timed out");
      expect(Date.now() - startedAt).toBeLessThan(500);
    });

    it("does not begin a delay when the execution is already aborted", async () => {
      const controller = new AbortController();
      controller.abort(new Error("caller already gone"));
      const ctx = mockContext({ operation: "delay", duration: 10_000, unit: "ms" });
      ctx.abortSignal = controller.signal;

      await expect(WaitDelayNode.run(ctx)).rejects.toThrow("caller already gone");
    });

    it("passes through data", async () => {
      const ctx = mockContext({ operation: "delay", duration: 10, unit: "ms", passthrough_data: { hello: "world" } });
      const result = await WaitDelayNode.run(ctx);
      expect(result).toEqual({ hello: "world" });
    });

    it("passes previous node output when no passthrough", async () => {
      const nodesResults: Record<string, any> = { prev_node: { previous: "data" } };
      const ctx = mockContext({ operation: "delay", duration: 10, unit: "ms" }, { nodesResults });
      const result = await WaitDelayNode.run(ctx);
      expect(result).toEqual({ previous: "data" });
    });
  });

  describe("until operation", () => {
    it("continues immediately for past timestamps", async () => {
      const past = new Date(Date.now() - 10000).toISOString();
      const start = Date.now();
      const ctx = mockContext({ operation: "until", timestamp: past });
      await WaitDelayNode.run(ctx);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100);
    });

    it("throws on invalid timestamp", async () => {
      const ctx = mockContext({ operation: "until", timestamp: "not-a-date" });
      expect(WaitDelayNode.run(ctx)).rejects.toThrow("Invalid timestamp");
    });
  });
});
