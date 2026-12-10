import { describe, it, expect } from "bun:test";
import { mockContext } from "./helpers";
import { DypaiDatabaseMutationNode } from "../dypai-database/actions/mutation";
import { DypaiDatabaseNode } from "../dypai-database";
import { validateNode } from "../../validation/nodeValidator";

/**
 * Mutation node tests — covers shape-based dispatch, error cases, and the
 * legacy alias path through the parent dispatcher.
 *
 * Uses a tagged-template-style mock for `sql` (matches postgres.js shape).
 * We don't actually run SQL — we capture what would be sent and assert
 * structure/branch coverage.
 */

function makeMockSql() {
  const calls: { kind: "tagged" | "unsafe" | "helper"; raw: string; args: any[] }[] = [];
  const sqlFn: any = (...args: any[]) => {
    // postgres.js sql() has two call modes:
    //   1) tagged template:  sql`SELECT ${x}`           → first arg is TemplateStringsArray
    //   2) helper for clauses: sql(obj), sql(table)     → first arg is object/string
    const first = args[0];
    if (Array.isArray(first) && (first as any).raw) {
      const raw = (first as TemplateStringsArray).join("?");
      calls.push({ kind: "tagged", raw, args: args.slice(1) });
    } else {
      calls.push({ kind: "helper", raw: JSON.stringify(first).slice(0, 200), args: args.slice(1) });
    }
    return Promise.resolve([{ id: "row-1", _captured: true }]);
  };
  sqlFn.unsafe = (q: string, params?: any[]) => {
    calls.push({ kind: "unsafe", raw: q, args: params || [] });
    return Promise.resolve([{ id: "row-1", _captured: true }]);
  };
  sqlFn.__isMockSql = true;
  return { sql: sqlFn, calls };
}

/** Find the FIRST tagged-template call that contains the substring. */
function findCall(calls: any[], substr: string) {
  return calls.find(c => c.kind === "tagged" && c.raw.toUpperCase().includes(substr.toUpperCase()));
}

function ctxWithSql(input: Record<string, any>, mockSql: any) {
  const ctx = mockContext(input);
  // @ts-expect-error — sql is stubbed null in mockContext for unit tests
  ctx.sql = mockSql;
  return ctx;
}

describe("dypai_database — mutation node (shape-dispatched CRUD)", () => {
  describe("shape validation (caught at validate() time)", () => {
    it("requires exactly one of insert/update/delete", () => {
      const issues = DypaiDatabaseNode.validate({ operation: "mutation", table: "x" });
      expect(issues.some(i => i.detail.includes("specify exactly one"))).toBe(true);
    });

    it("rejects when more than one shape is set", () => {
      const issues = DypaiDatabaseNode.validate({
        operation: "mutation",
        table: "x",
        insert: { a: 1 },
        update: { a: 2 },
      });
      expect(issues.some(i => i.detail.includes("not multiple"))).toBe(true);
    });

    it("requires `where` for update", () => {
      const issues = DypaiDatabaseNode.validate({
        operation: "mutation",
        table: "x",
        update: { a: 1 },
      });
      expect(issues.some(i => i.detail.includes("'where' is required"))).toBe(true);
    });

    it("requires `where` for delete", () => {
      const issues = DypaiDatabaseNode.validate({
        operation: "mutation",
        table: "x",
        delete: true,
      });
      expect(issues.some(i => i.detail.includes("'where' is required"))).toBe(true);
    });

    it("rejects on_conflict without insert", () => {
      const issues = DypaiDatabaseNode.validate({
        operation: "mutation",
        table: "x",
        update: { a: 1 },
        where: { id: 1 },
        on_conflict: { columns: ["id"] },
      });
      expect(issues.some(i => i.detail.includes("on_conflict"))).toBe(true);
    });

    it("requires `table`", () => {
      const issues = DypaiDatabaseNode.validate({
        operation: "mutation",
        insert: { a: 1 },
      });
      expect(issues.some(i => i.detail.includes("'table' is required"))).toBe(true);
    });

    it("accepts a valid insert", () => {
      const issues = DypaiDatabaseNode.validate({
        operation: "mutation",
        table: "items",
        insert: { name: "x" },
      });
      expect(issues.length).toBe(0);
    });

    it("accepts a valid upsert (insert + on_conflict)", () => {
      const issues = DypaiDatabaseNode.validate({
        operation: "mutation",
        table: "items",
        insert: { id: 1, name: "x" },
        on_conflict: { columns: ["id"], action: "update" },
      });
      expect(issues.length).toBe(0);
    });
  });

  describe("execution", () => {
    it("INSERT emits an INSERT INTO ... RETURNING", async () => {
      const { sql, calls } = makeMockSql();
      const ctx = ctxWithSql({
        table: "items",
        insert: { name: "widget", user_id: "abc" },
      }, sql);
      await DypaiDatabaseMutationNode.run(ctx);
      const insertCall = findCall(calls, "INSERT INTO");
      expect(insertCall).toBeDefined();
      expect(insertCall.raw).toContain("RETURNING");
    });

    it("UPDATE emits UPDATE ... WHERE ... RETURNING", async () => {
      const { sql, calls } = makeMockSql();
      const ctx = ctxWithSql({
        table: "items",
        update: { name: "new" },
        where: { id: "abc" },
      }, sql);
      await DypaiDatabaseMutationNode.run(ctx);
      const updateCall = findCall(calls, "UPDATE");
      expect(updateCall).toBeDefined();
      expect(updateCall.raw).toContain("WHERE");
      expect(updateCall.raw).toContain("RETURNING");
    });

    it("DELETE emits DELETE FROM ... WHERE ... RETURNING", async () => {
      const { sql, calls } = makeMockSql();
      const ctx = ctxWithSql({
        table: "items",
        delete: true,
        where: { id: "abc" },
      }, sql);
      await DypaiDatabaseMutationNode.run(ctx);
      const delCall = findCall(calls, "DELETE FROM");
      expect(delCall).toBeDefined();
      expect(delCall.raw).toContain("WHERE");
      expect(delCall.raw).toContain("RETURNING");
    });

    it("UPSERT (action=update) emits ON CONFLICT DO UPDATE", async () => {
      const { sql, calls } = makeMockSql();
      const ctx = ctxWithSql({
        table: "items",
        insert: { id: "abc", name: "widget" },
        on_conflict: { columns: ["id"], action: "update" },
      }, sql);
      await DypaiDatabaseMutationNode.run(ctx);
      const upsertCall = findCall(calls, "ON CONFLICT");
      expect(upsertCall).toBeDefined();
      expect(upsertCall.raw).toContain("DO UPDATE SET");
    });

    it("UPSERT (action=ignore) emits ON CONFLICT DO NOTHING", async () => {
      const { sql, calls } = makeMockSql();
      const ctx = ctxWithSql({
        table: "items",
        insert: { id: "abc", name: "widget" },
        on_conflict: { columns: ["id"], action: "ignore" },
      }, sql);
      await DypaiDatabaseMutationNode.run(ctx);
      const upsertCall = findCall(calls, "ON CONFLICT");
      expect(upsertCall).toBeDefined();
      expect(upsertCall.raw).toContain("DO NOTHING");
    });

    it("rejects update without where at runtime even if validate was bypassed", async () => {
      const { sql } = makeMockSql();
      const ctx = ctxWithSql({
        table: "items",
        update: { name: "x" },
      }, sql);
      await expect(DypaiDatabaseMutationNode.run(ctx)).rejects.toThrow(/where/i);
    });

    it("rejects multiple operations at runtime even if validate was bypassed", async () => {
      const { sql } = makeMockSql();
      const ctx = ctxWithSql({
        table: "items",
        insert: { a: 1 },
        update: { b: 2 },
      }, sql);
      await expect(DypaiDatabaseMutationNode.run(ctx)).rejects.toThrow(/exactly one/);
    });
  });
});

describe("dypai_database — catalog visibility", () => {
  it("only exposes canonical agent-facing operations", () => {
    const opParam = DypaiDatabaseNode.parameters.find(p => p.name === "operation") as any;
    const visibleValues = opParam.options.map((o: any) => o.value).sort();
    expect(visibleValues).toEqual(["mutation", "query", "semantic_search"]);
  });

  it("accepts zero_or_one output cardinality for query nodes", () => {
    const node = {
      id: "lookup",
      node_type: "dypai_database",
      parameters: {
        operation: "query",
        query: "SELECT id FROM public.items WHERE id = ${input.id} LIMIT 1",
        output_cardinality: "zero_or_one",
      },
    };

    const errors = validateNode(
      node,
      DypaiDatabaseNode,
      new Set(["lookup"]),
      new Set(),
    );

    expect(errors.some((error) => error.error === "invalid_parameter")).toBe(false);
  });

  it("marks custom SQL query with raw renderMode", () => {
    const queryParam = DypaiDatabaseNode.parameters.find(p => p.name === "query");
    expect(queryParam?.renderMode).toBe("raw");
  });
});
