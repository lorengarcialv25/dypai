import { describe, it, expect } from "bun:test";
import { MergeNode } from "../merge";
import { mockContext } from "./helpers";

describe("Merge Node", () => {
  describe("append operation", () => {
    it("concatenates two arrays", async () => {
      const ctx = mockContext({ operation: "append", input_a: [1, 2], input_b: [3, 4] });
      const result = await MergeNode.run(ctx);
      expect(result).toEqual([1, 2, 3, 4]);
    });

    it("handles empty arrays", async () => {
      const ctx = mockContext({ operation: "append", input_a: [], input_b: [1] });
      const result = await MergeNode.run(ctx);
      expect(result).toEqual([1]);
    });
  });

  describe("join operation", () => {
    const users = [
      { id: 1, name: "alice" },
      { id: 2, name: "bob" },
      { id: 3, name: "charlie" },
    ];
    const orders = [
      { user_id: 1, product: "laptop" },
      { user_id: 2, product: "phone" },
      { user_id: 2, product: "tablet" },
    ];

    it("inner join by key", async () => {
      const ctx = mockContext({
        operation: "join", input_a: users, input_b: orders,
        join_key_a: "id", join_key_b: "user_id", join_type: "inner",
      });
      const result = await MergeNode.run(ctx);
      expect(result).toHaveLength(3); // alice-laptop, bob-phone, bob-tablet
      expect(result[0].name).toBe("alice");
      expect(result[0].product).toBe("laptop");
    });

    it("left join preserves unmatched A", async () => {
      const ctx = mockContext({
        operation: "join", input_a: users, input_b: orders,
        join_key_a: "id", join_key_b: "user_id", join_type: "left",
      });
      const result = await MergeNode.run(ctx);
      expect(result).toHaveLength(4); // alice-laptop, bob-phone, bob-tablet, charlie(no match)
      const charlie = result.find((r: any) => r.name === "charlie");
      expect(charlie.product).toBeUndefined();
    });

    it("outer join includes all", async () => {
      const extraOrders = [...orders, { user_id: 99, product: "monitor" }];
      const ctx = mockContext({
        operation: "join", input_a: users, input_b: extraOrders,
        join_key_a: "id", join_key_b: "user_id", join_type: "outer",
      });
      const result = await MergeNode.run(ctx);
      const monitor = result.find((r: any) => r.product === "monitor");
      expect(monitor).toBeDefined();
    });
  });

  describe("zip operation", () => {
    it("pairs items by index", async () => {
      const ctx = mockContext({ operation: "zip", input_a: ["a", "b", "c"], input_b: [1, 2, 3] });
      const result = await MergeNode.run(ctx);
      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({ a: "a", b: 1, index: 0 });
    });

    it("handles unequal lengths", async () => {
      const ctx = mockContext({ operation: "zip", input_a: ["a", "b"], input_b: [1] });
      const result = await MergeNode.run(ctx);
      expect(result).toHaveLength(2);
      expect(result[1]).toEqual({ a: "b", b: null, index: 1 });
    });
  });

  describe("object_merge operation", () => {
    it("deep merges objects (B wins)", async () => {
      const ctx = mockContext({
        operation: "object_merge",
        input_a: { name: "alice", settings: { theme: "dark" } },
        input_b: { age: 30, settings: { lang: "en" } },
        merge_priority: "b_wins",
      });
      const result = await MergeNode.run(ctx);
      expect(result.name).toBe("alice");
      expect(result.age).toBe(30);
      expect(result.settings).toEqual({ theme: "dark", lang: "en" });
    });

    it("deep merges objects (A wins)", async () => {
      const ctx = mockContext({
        operation: "object_merge",
        input_a: { x: 1 },
        input_b: { x: 2, y: 3 },
        merge_priority: "a_wins",
      });
      const result = await MergeNode.run(ctx);
      expect(result.x).toBe(1);
      expect(result.y).toBe(3);
    });
  });
});
