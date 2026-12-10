import { describe, it, expect } from "bun:test";
import { FilterNode } from "../filter";
import { mockContext } from "./helpers";

describe("Filter Node", () => {
  const users = [
    { name: "alice", age: 30, active: true },
    { name: "bob", age: 17, active: true },
    { name: "charlie", age: 25, active: false },
    { name: "diana", age: 40, active: true },
  ];

  it("marks expression with raw renderMode", () => {
    const expressionParam = FilterNode.parameters.find((p) => p.name === "expression");
    expect(expressionParam?.renderMode).toBe("raw");
  });

  describe("conditions mode", () => {
    it("filters with eq operator", async () => {
      const ctx = mockContext({
        mode: "conditions", items: users, combine: "all",
        conditions: [{ field: "active", operator: "eq", value: true }],
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(3);
    });

    it("filters with gt operator", async () => {
      const ctx = mockContext({
        mode: "conditions", items: users, combine: "all",
        conditions: [{ field: "age", operator: "gt", value: 25 }],
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(2); // alice(30), diana(40)
    });

    it("combines with AND", async () => {
      const ctx = mockContext({
        mode: "conditions", items: users, combine: "all",
        conditions: [
          { field: "age", operator: "gte", value: 25 },
          { field: "active", operator: "eq", value: true },
        ],
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(2); // alice(30), diana(40)
    });

    it("combines with OR", async () => {
      const ctx = mockContext({
        mode: "conditions", items: users, combine: "any",
        conditions: [
          { field: "name", operator: "eq", value: "bob" },
          { field: "age", operator: "gt", value: 35 },
        ],
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(2); // bob, diana
    });

    it("handles contains operator", async () => {
      const ctx = mockContext({
        mode: "conditions", items: users, combine: "all",
        conditions: [{ field: "name", operator: "contains", value: "li" }],
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(2); // alice, charlie
    });

    it("handles is_empty operator", async () => {
      const items = [{ val: "" }, { val: "hello" }, { val: null }, { val: [] }];
      const ctx = mockContext({
        mode: "conditions", items, combine: "all",
        conditions: [{ field: "val", operator: "is_empty" }],
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(3); // "", null, []
    });
  });

  describe("expression mode", () => {
    it("filters with JS expression", async () => {
      const ctx = mockContext({
        mode: "expression", items: users,
        expression: "item.age >= 25 && item.active === true",
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(2); // alice, diana
    });
  });

  describe("options", () => {
    it("returns discarded items when requested", async () => {
      const ctx = mockContext({
        mode: "conditions", items: users, combine: "all",
        conditions: [{ field: "active", operator: "eq", value: true }],
        return_discarded: true,
      });
      const result = await FilterNode.run(ctx);
      expect(result.kept).toHaveLength(3);
      expect(result.discarded).toHaveLength(1);
      expect(result.discarded[0].name).toBe("charlie");
    });

    it("respects limit", async () => {
      const ctx = mockContext({
        mode: "conditions", items: users, combine: "all",
        conditions: [{ field: "active", operator: "eq", value: true }],
        limit: 2,
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(2);
    });
  });

  describe("nested field access", () => {
    it("filters by nested field", async () => {
      const items = [
        { user: { role: "admin" } },
        { user: { role: "user" } },
        { user: { role: "admin" } },
      ];
      const ctx = mockContext({
        mode: "conditions", items, combine: "all",
        conditions: [{ field: "user.role", operator: "eq", value: "admin" }],
      });
      const result = await FilterNode.run(ctx);
      expect(result).toHaveLength(2);
    });
  });
});
