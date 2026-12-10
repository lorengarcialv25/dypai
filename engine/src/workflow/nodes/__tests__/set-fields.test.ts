import { describe, it, expect } from "bun:test";
import { SetFieldsNode } from "../set-fields";
import { mockContext } from "./helpers";

describe("Set Fields Node", () => {
  describe("set operation", () => {
    it("adds new fields", async () => {
      const ctx = mockContext({ operation: "set", input_data: { name: "alice" }, fields: { age: 30, active: true } });
      const result = await SetFieldsNode.run(ctx);
      expect(result).toEqual({ name: "alice", age: 30, active: true });
    });

    it("overwrites existing fields", async () => {
      const ctx = mockContext({ operation: "set", input_data: { status: "pending" }, fields: { status: "active" } });
      const result = await SetFieldsNode.run(ctx);
      expect(result.status).toBe("active");
    });

    it("supports dot-path nesting", async () => {
      const ctx = mockContext({ operation: "set", input_data: {}, fields: { "user.name": "bob", "user.age": 25 } });
      const result = await SetFieldsNode.run(ctx);
      expect(result.user).toEqual({ name: "bob", age: 25 });
    });

    it("works on arrays of objects", async () => {
      const data = [{ id: 1 }, { id: 2 }];
      const ctx = mockContext({ operation: "set", input_data: data, fields: { processed: true } });
      const result = await SetFieldsNode.run(ctx);
      expect(result).toEqual([{ id: 1, processed: true }, { id: 2, processed: true }]);
    });
  });

  describe("compose operation", () => {
    it("builds a fresh object instead of enriching upstream array items", async () => {
      const ctx = mockContext(
        { operation: "compose", fields: { total: 2, "meta.status": "ok" } },
        { nodesResults: { previous: [{ id: 1 }, { id: 2 }] } },
      );
      const result = await SetFieldsNode.run(ctx);
      expect(result).toEqual({ total: 2, meta: { status: "ok" } });
    });
  });

  describe("rename operation", () => {
    it("renames fields", async () => {
      const ctx = mockContext({ operation: "rename", input_data: { first_name: "alice", last_name: "smith" }, rename_map: { first_name: "name" } });
      const result = await SetFieldsNode.run(ctx);
      expect(result.name).toBe("alice");
      expect(result.first_name).toBeUndefined();
      expect(result.last_name).toBe("smith");
    });
  });

  describe("remove operation", () => {
    it("removes specified fields", async () => {
      const ctx = mockContext({ operation: "remove", input_data: { name: "alice", password: "secret", age: 30 }, field_list: "password, age" });
      const result = await SetFieldsNode.run(ctx);
      expect(result).toEqual({ name: "alice" });
    });
  });

  describe("keep operation", () => {
    it("keeps only specified fields", async () => {
      const ctx = mockContext({ operation: "keep", input_data: { name: "alice", password: "secret", age: 30 }, field_list: "name, age" });
      const result = await SetFieldsNode.run(ctx);
      expect(result).toEqual({ name: "alice", age: 30 });
    });
  });

  describe("merge operation", () => {
    it("deep merges objects", async () => {
      const ctx = mockContext({
        operation: "merge",
        input_data: { user: { name: "alice", settings: { theme: "dark" } } },
        merge_object: { user: { age: 30, settings: { lang: "en" } } },
      });
      const result = await SetFieldsNode.run(ctx);
      expect(result.user.name).toBe("alice");
      expect(result.user.age).toBe(30);
      expect(result.user.settings).toEqual({ theme: "dark", lang: "en" });
    });
  });
});
