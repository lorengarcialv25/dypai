import { describe, it, expect } from "bun:test";
import { ForEachNode } from "../foreach";
import { mockContext } from "./helpers";

describe("ForEach Node", () => {
  it("marks map expression with raw renderMode", () => {
    const expressionParam = ForEachNode.parameters.find((p) => p.name === "expression");
    expect(expressionParam?.renderMode).toBe("raw");
  });

  describe("foreach operation", () => {
    it("iterates over array with metadata", async () => {
      const ctx = mockContext({ operation: "foreach", items: [10, 20, 30], limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toHaveLength(3);
      expect(result.items[0]).toEqual({ item: 10, index: 0, is_first: true, is_last: false });
      expect(result.items[2]).toEqual({ item: 30, index: 2, is_first: false, is_last: true });
      expect(result.total).toBe(3);
    });

    it("handles empty array", async () => {
      const ctx = mockContext({ operation: "foreach", items: [], limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it("respects limit", async () => {
      const ctx = mockContext({ operation: "foreach", items: [1, 2, 3, 4, 5], limit: 3 });
      const result = await ForEachNode.run(ctx);
      expect(result.processed).toBe(3);
    });

    it("handles objects in array", async () => {
      const items = [{ name: "a" }, { name: "b" }];
      const ctx = mockContext({ operation: "foreach", items, limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items[0].item).toEqual({ name: "a" });
    });
  });

  describe("map operation", () => {
    it("transforms items with expression", async () => {
      const items = [{ name: "alice", age: 30 }, { name: "bob", age: 25 }];
      const ctx = mockContext({ operation: "map", items, expression: "item.name", limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toEqual(["alice", "bob"]);
    });

    it("handles dot-path extraction", async () => {
      const items = [{ user: { name: "alice" } }];
      const ctx = mockContext({ operation: "map", items, expression: "item.user.name", limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toEqual(["alice"]);
    });

    it("returns original items when no expression", async () => {
      const items = [1, 2, 3];
      const ctx = mockContext({ operation: "map", items, limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toEqual([1, 2, 3]);
    });
  });

  describe("range operation", () => {
    it("generates ascending range", async () => {
      const ctx = mockContext({ operation: "range", range_start: 0, range_end: 5, range_step: 1, limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toEqual([0, 1, 2, 3, 4]);
    });

    it("generates range with step", async () => {
      const ctx = mockContext({ operation: "range", range_start: 0, range_end: 10, range_step: 3, limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toEqual([0, 3, 6, 9]);
    });

    it("generates descending range", async () => {
      const ctx = mockContext({ operation: "range", range_start: 5, range_end: 0, range_step: -1, limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.items).toEqual([5, 4, 3, 2, 1]);
    });

    it("throws on zero step", async () => {
      const ctx = mockContext({ operation: "range", range_start: 0, range_end: 5, range_step: 0, limit: 1000 });
      expect(ForEachNode.run(ctx)).rejects.toThrow("Step cannot be zero");
    });
  });

  describe("batch operation", () => {
    it("splits array into batches", async () => {
      const ctx = mockContext({ operation: "batch", items: [1, 2, 3, 4, 5], batch_size: 2, limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.batches).toEqual([[1, 2], [3, 4], [5]]);
      expect(result.total_batches).toBe(3);
      expect(result.total_items).toBe(5);
    });

    it("handles batch size larger than array", async () => {
      const ctx = mockContext({ operation: "batch", items: [1, 2], batch_size: 10, limit: 1000 });
      const result = await ForEachNode.run(ctx);
      expect(result.batches).toEqual([[1, 2]]);
      expect(result.total_batches).toBe(1);
    });
  });
});
