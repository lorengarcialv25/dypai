import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { SupabaseNode, buildFilterQuery, normalizeHost } from "../supabase";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

const creds = { credentials: { host: "https://proj.supabase.co", serviceRole: "sb_secret_KEY" } };

describe("Supabase Node", () => {
  describe("normalizeHost", () => {
    it("strips a trailing /rest/v1", () => {
      expect(normalizeHost("https://proj.supabase.co/rest/v1")).toBe("https://proj.supabase.co");
    });
    it("strips trailing slashes", () => {
      expect(normalizeHost("https://proj.supabase.co/")).toBe("https://proj.supabase.co");
    });
    it("rejects an empty host", () => {
      expect(() => normalizeHost("")).toThrow("missing the project URL");
    });
  });

  describe("buildFilterQuery", () => {
    it("returns one key per column in the simple case", () => {
      expect(buildFilterQuery([
        { column: "status", operator: "eq", value: "active" },
        { column: "age", operator: "gte", value: 18 },
      ])).toEqual({ status: "eq.active", age: "gte.18" });
    });

    it("collapses into and=() when a column repeats", () => {
      expect(buildFilterQuery([
        { column: "created_at", operator: "gte", value: "2026-01-01" },
        { column: "created_at", operator: "lte", value: "2026-12-31" },
      ])).toEqual({ and: "(created_at.gte.2026-01-01,created_at.lte.2026-12-31)" });
    });

    it("renders an OR group", () => {
      expect(buildFilterQuery([
        { or: [{ column: "role", operator: "eq", value: "admin" }, { column: "role", operator: "eq", value: "owner" }] },
      ])).toEqual({ and: "(or(role.eq.admin,role.eq.owner))" });
    });

    it("renders IN lists and quotes values with commas", () => {
      expect(buildFilterQuery([{ column: "id", operator: "in", value: [1, 2, 3] }]))
        .toEqual({ id: "in.(1,2,3)" });
      expect(buildFilterQuery([{ column: "name", operator: "in", value: ["Ana, S.L.", "Luis"] }]))
        .toEqual({ name: 'in.("Ana, S.L.",Luis)' });
    });

    it("maps null checks to PostgREST is/not.is", () => {
      expect(buildFilterQuery([{ column: "deleted_at", operator: "is_null" }]))
        .toEqual({ deleted_at: "is.null" });
      expect(buildFilterQuery([{ column: "email", operator: "not_null" }]))
        .toEqual({ email: "not.is.null" });
    });

    it("accepts `field` as an alias for `column`", () => {
      expect(buildFilterQuery([{ field: "status", operator: "eq", value: "x" }])).toEqual({ status: "eq.x" });
    });

    it("rejects an unknown operator", () => {
      expect(() => buildFilterQuery([{ column: "a", operator: "wat", value: 1 }]))
        .toThrow("Unsupported filter operator 'wat'");
    });

    it("rejects a filter with no column", () => {
      expect(() => buildFilterQuery([{ operator: "eq", value: 1 }]))
        .toThrow("missing 'column'");
    });

    it("returns nothing for an empty list", () => {
      expect(buildFilterQuery([])).toEqual({});
      expect(buildFilterQuery(undefined)).toEqual({});
    });
  });

  it("sends both apikey and Authorization headers", async () => {
    const spy = mockFetch([{ id: 1 }]);
    const ctx = mockContext({ operation: "row_get_many", table: "users" }, creds);
    await SupabaseNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("https://proj.supabase.co/rest/v1/users");
    expect(opts.headers.apikey).toBe("sb_secret_KEY");
    expect(opts.headers.Authorization).toBe("Bearer sb_secret_KEY");
  });

  it("unwraps a single-object insert into the row itself", async () => {
    const spy = mockFetch([{ id: 7, name: "Ana" }]);
    const ctx = mockContext(
      { operation: "row_create", table: "users", data: { name: "Ana" } },
      creds
    );
    const result = await SupabaseNode.run(ctx);

    expect(result).toEqual({ id: 7, name: "Ana" });
    const [, opts] = spy.mock.calls[0];
    expect(opts.method).toBe("POST");
    expect(opts.headers.Prefer).toBe("return=representation");
    expect(JSON.parse(opts.body)).toEqual({ name: "Ana" });
  });

  it("keeps the array shape for a bulk insert", async () => {
    mockFetch([{ id: 1 }, { id: 2 }]);
    const ctx = mockContext(
      { operation: "row_create", table: "users", data: '[{"name":"A"},{"name":"B"}]' },
      creds
    );
    const result = await SupabaseNode.run(ctx);

    expect(result.rows).toHaveLength(2);
    expect(result.total).toBe(2);
  });

  it("applies filters, ordering and paging when listing", async () => {
    const spy = mockFetch([{ id: 1 }]);
    const ctx = mockContext(
      {
        operation: "row_get_many", table: "orders",
        filters: [{ column: "status", operator: "eq", value: "paid" }],
        select: "id,total", order_by: "created_at", order_direction: "desc",
        limit: 25, offset: 50,
      },
      creds
    );
    const result = await SupabaseNode.run(ctx);

    expect(result.rows).toHaveLength(1);
    const url = spy.mock.calls[0][0];
    expect(url).toContain("status=eq.paid");
    expect(url).toContain("select=id%2Ctotal");
    expect(url).toContain("order=created_at.desc");
    expect(url).toContain("limit=25");
    expect(url).toContain("offset=50");
  });

  it("throws a clear error when get finds nothing", async () => {
    mockFetch([]);
    const ctx = mockContext(
      { operation: "row_get", table: "users", filters: [{ column: "id", operator: "eq", value: 999 }] },
      creds
    );
    await expect(SupabaseNode.run(ctx)).rejects.toThrow("No row matched the given filters");
  });

  it("upserts with merge-duplicates and on_conflict", async () => {
    const spy = mockFetch([{ id: 1, email: "a@b.com" }]);
    const ctx = mockContext(
      { operation: "row_upsert", table: "users", data: { email: "a@b.com" }, on_conflict: "email" },
      creds
    );
    await SupabaseNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(opts.headers.Prefer).toBe("return=representation,resolution=merge-duplicates");
    expect(url).toContain("on_conflict=email");
  });

  it("uses the profile headers only for non-public schemas", async () => {
    const spy = mockFetch([{ id: 1 }]);
    await SupabaseNode.run(mockContext({ operation: "row_get_many", table: "t", schema: "analytics" }, creds));
    expect(spy.mock.calls[0][1].headers["Accept-Profile"]).toBe("analytics");

    fetchSpy.mockRestore();
    const spy2 = mockFetch([{ id: 1 }]);
    await SupabaseNode.run(mockContext({ operation: "row_get_many", table: "t", schema: "public" }, creds));
    expect(spy2.mock.calls[0][1].headers["Accept-Profile"]).toBeUndefined();
  });

  it("uses Content-Profile on writes", async () => {
    const spy = mockFetch([{ id: 1 }]);
    await SupabaseNode.run(mockContext(
      { operation: "row_create", table: "t", schema: "analytics", data: { a: 1 } }, creds));
    expect(spy.mock.calls[0][1].headers["Content-Profile"]).toBe("analytics");
  });

  it("reports how many rows a delete removed", async () => {
    const spy = mockFetch([{ id: 1 }, { id: 2 }]);
    const ctx = mockContext(
      { operation: "row_delete", table: "logs", filters: [{ column: "level", operator: "eq", value: "debug" }] },
      creds
    );
    const result = await SupabaseNode.run(ctx);

    expect(result.deleted).toBe(2);
    expect(spy.mock.calls[0][1].method).toBe("DELETE");
  });

  it("calls an RPC function with named arguments", async () => {
    const spy = mockFetch({ total: 42 });
    const ctx = mockContext(
      { operation: "rpc_call", function_name: "compute_total", function_args: { user_id: 7 } },
      creds
    );
    const result = await SupabaseNode.run(ctx);

    expect(result.total).toBe(42);
    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("/rest/v1/rpc/compute_total");
    expect(JSON.parse(opts.body)).toEqual({ user_id: 7 });
  });

  it("surfaces PostgREST error envelopes", async () => {
    mockFetch({ message: "relation does not exist", code: "PGRST205", hint: "check the name" }, 404);
    const ctx = mockContext({ operation: "row_get_many", table: "nope" }, creds);
    await expect(SupabaseNode.run(ctx)).rejects.toThrow("PGRST205");
  });

  it("normalizes common Postgres error codes", () => {
    const norm = (message: string) =>
      SupabaseNode.normalizeError!({
        error: new Error(message), step: { node_type: "supabase" }, input: {}, context: {} as any,
      });
    expect(norm("Supabase API error (409) [23505]: dup")).toContain("Unique constraint violation");
    expect(norm("Supabase API error (400) [PGRST204]: col")).toContain("does not exist in the table");
    expect(norm("Supabase API error (401): bad")).toContain("rejected the key");
  });

  describe("validate()", () => {
    it("blocks an unfiltered update or delete", () => {
      expect(SupabaseNode.validate!({ operation: "row_update", table: "t", data: {} })[0].detail)
        .toContain("EVERY row");
      expect(SupabaseNode.validate!({ operation: "row_delete", table: "t" })[0].detail)
        .toContain("EVERY row");
    });

    it("allows update and delete once filtered", () => {
      expect(SupabaseNode.validate!({
        operation: "row_delete", table: "t", filters: [{ column: "id", operator: "eq", value: 1 }],
      })).toEqual([]);
    });

    it("catches malformed data JSON", () => {
      expect(SupabaseNode.validate!({ operation: "row_create", table: "t", data: "{nope" })[0].detail)
        .toContain("'data' is not valid JSON");
    });

    it("catches bad filter operators at build time", () => {
      const issues = SupabaseNode.validate!({
        operation: "row_get_many", table: "t", filters: [{ column: "a", operator: "wat" }],
      });
      expect(issues[0].detail).toContain("unsupported operator 'wat'");
    });

    it("catches a filter with no column", () => {
      const issues = SupabaseNode.validate!({
        operation: "row_get_many", table: "t", filters: [{ operator: "eq", value: 1 }],
      });
      expect(issues[0].detail).toContain("missing 'column'");
    });
  });
});
