import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { NocoDbNode, buildNocoWhere } from "../nocodb";
import { BaserowNode, buildBaserowFilters } from "../baserow";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    body === null
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("NocoDB Node", () => {
  const creds = { credentials: { host: "https://app.nocodb.com", apiToken: "xc_TOKEN" } };

  describe("buildNocoWhere", () => {
    it("returns nothing for an empty list", () => {
      expect(buildNocoWhere([])).toBeUndefined();
      expect(buildNocoWhere(undefined)).toBeUndefined();
    });

    it("joins conditions with ~and", () => {
      expect(buildNocoWhere([
        { column: "Status", operator: "eq", value: "Open" },
        { column: "Age", operator: "gte", value: 18 },
      ])).toBe("(Status,eq,Open)~and(Age,ge,18)");
    });

    it("maps null checks to the two-part form", () => {
      expect(buildNocoWhere([{ column: "Done", operator: "is_null" }])).toBe("(Done,isnull)");
      expect(buildNocoWhere([{ column: "Done", operator: "not_null" }])).toBe("(Done,isnotnull)");
    });

    it("rejects values containing NocoDB's unescapable delimiters", () => {
      for (const bad of ["a,b", "a(b", "a)b", "a~b"]) {
        expect(() => buildNocoWhere([{ column: "T", operator: "eq", value: bad }]))
          .toThrow("cannot escape");
      }
    });

    it("rejects a missing column and an unknown operator", () => {
      expect(() => buildNocoWhere([{ operator: "eq", value: 1 }])).toThrow("missing 'column'");
      expect(() => buildNocoWhere([{ column: "a", operator: "wat" }])).toThrow("Unsupported filter operator");
    });
  });

  it("authenticates with the xc-token header", async () => {
    const spy = mockFetch({ list: [], pageInfo: {} });
    await NocoDbNode.run(mockContext({ operation: "record_get_many", table_id: "tbl1" }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("https://app.nocodb.com/api/v2/tables/tbl1/records");
    expect(opts.headers["xc-token"]).toBe("xc_TOKEN");
    expect(opts.headers.Authorization).toBeUndefined();
  });

  it("unwraps `list` and reports pagination", async () => {
    mockFetch({ list: [{ Id: 1 }, { Id: 2 }], pageInfo: { totalRows: 9 } });
    const result = await NocoDbNode.run(mockContext(
      { operation: "record_get_many", table_id: "tbl1" }, creds));

    expect(result.records).toHaveLength(2);
    expect(result.page_info.totalRows).toBe(9);
  });

  it("caps the page size at NocoDB's limit", async () => {
    const spy = mockFetch({ list: [] });
    await NocoDbNode.run(mockContext(
      { operation: "record_get_many", table_id: "tbl1", limit: 99999 }, creds));
    expect(spy.mock.calls[0][0]).toContain("limit=1000");
  });

  it("sends the record ID in the body on update, as v2 expects", async () => {
    const spy = mockFetch({ Id: 5 });
    await NocoDbNode.run(mockContext(
      { operation: "record_update", table_id: "tbl1", record_id: "5", data: { Title: "Nuevo" } }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("/tables/tbl1/records");
    expect(url).not.toContain("/records/5");
    expect(opts.method).toBe("PATCH");
    expect(JSON.parse(opts.body)).toEqual({ Id: "5", Title: "Nuevo" });
  });

  it("unwraps a single-object create", async () => {
    mockFetch({ Id: 7 });
    const result = await NocoDbNode.run(mockContext(
      { operation: "record_create", table_id: "tbl1", data: { Title: "X" } }, creds));
    expect(result).toEqual({ Id: 7 });
  });

  it("counts with the filter applied", async () => {
    const spy = mockFetch({ count: 12 });
    const result = await NocoDbNode.run(mockContext(
      { operation: "record_count", table_id: "tbl1",
        filters: [{ column: "Status", operator: "eq", value: "Open" }] }, creds));

    expect(result).toEqual({ count: 12 });
    expect(spy.mock.calls[0][0]).toContain("/records/count");
    expect(spy.mock.calls[0][0]).toContain("where=");
  });

  it("catches bad filters at build time", () => {
    expect(NocoDbNode.validate!({ operation: "record_get_many", filters: [{ column: "a", operator: "wat" }] })[0].detail)
      .toContain("unsupported operator 'wat'");
    expect(NocoDbNode.validate!({ operation: "record_create", data: "{no" })[0].detail)
      .toContain("not valid JSON");
  });
});

describe("Baserow Node", () => {
  const creds = { credentials: { host: "https://api.baserow.io", token: "TOK" } };

  describe("buildBaserowFilters", () => {
    it("returns nothing for an empty list", () => {
      expect(buildBaserowFilters([])).toEqual({});
    });

    it("emits one query key per filter", () => {
      expect(buildBaserowFilters([
        { column: "Name", operator: "eq", value: "Ana" },
        { column: "Age", operator: "gte", value: 18 },
      ])).toEqual({ filter__Name__equal: "Ana", filter__Age__higher_than_or_equal: "18" });
    });

    it("adds filter_type=OR only when matching any", () => {
      expect(buildBaserowFilters([{ column: "A", operator: "eq", value: 1 }], true).filter_type).toBe("OR");
      expect(buildBaserowFilters([{ column: "A", operator: "eq", value: 1 }]).filter_type).toBeUndefined();
    });

    it("sends an empty value for the empty/not_empty types", () => {
      expect(buildBaserowFilters([{ column: "N", operator: "is_null" }])).toEqual({ filter__N__empty: "" });
    });

    it("reports a collision instead of dropping a filter", () => {
      expect(() => buildBaserowFilters([
        { column: "A", operator: "eq", value: 1 },
        { column: "A", operator: "eq", value: 2 },
      ])).toThrow("cannot express that in one request");
    });

    it("allows two operators on the same field", () => {
      expect(buildBaserowFilters([
        { column: "Age", operator: "gte", value: 10 },
        { column: "Age", operator: "lte", value: 20 },
      ])).toEqual({ filter__Age__higher_than_or_equal: "10", filter__Age__lower_than_or_equal: "20" });
    });

    it("rejects a missing column and an unknown operator", () => {
      expect(() => buildBaserowFilters([{ operator: "eq", value: 1 }])).toThrow("missing 'column'");
      expect(() => buildBaserowFilters([{ column: "a", operator: "wat" }])).toThrow("Unsupported filter operator");
    });
  });

  it("uses the Token auth scheme, not Bearer", async () => {
    const spy = mockFetch({ results: [], count: 0 });
    await BaserowNode.run(mockContext({ operation: "row_get_many", table_id: "42" }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("https://api.baserow.io/api/database/rows/table/42/");
    expect(opts.headers.Authorization).toBe("Token TOK");
  });

  it("always asks for readable field names", async () => {
    const spy = mockFetch({ results: [], count: 0 });
    await BaserowNode.run(mockContext({ operation: "row_get_many", table_id: "42" }, creds));
    expect(spy.mock.calls[0][0]).toContain("user_field_names=true");
  });

  it("unwraps `results` and keeps the total count", async () => {
    mockFetch({ results: [{ id: 1 }, { id: 2 }], count: 57 });
    const result = await BaserowNode.run(mockContext(
      { operation: "row_get_many", table_id: "42" }, creds));

    expect(result.rows).toHaveLength(2);
    expect(result.count).toBe(57);
  });

  it("caps the page size at Baserow's limit", async () => {
    const spy = mockFetch({ results: [] });
    await BaserowNode.run(mockContext(
      { operation: "row_get_many", table_id: "42", limit: 5000 }, creds));
    expect(spy.mock.calls[0][0]).toContain("size=200");
  });

  it("passes search and ordering through", async () => {
    const spy = mockFetch({ results: [] });
    await BaserowNode.run(mockContext(
      { operation: "row_get_many", table_id: "42", search: "ana", order_by: "-Created" }, creds));

    const url = spy.mock.calls[0][0];
    expect(url).toContain("search=ana");
    expect(url).toContain("order_by=-Created");
  });

  it("updates with PATCH on the row URL", async () => {
    const spy = mockFetch({ id: 3 });
    await BaserowNode.run(mockContext(
      { operation: "row_update", table_id: "42", row_id: "3", data: { Name: "Nuevo" } }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("/rows/table/42/3/");
    expect(opts.method).toBe("PATCH");
  });

  it("lists fields", async () => {
    mockFetch([{ id: 1, name: "Name" }, { id: 2, name: "Age" }]);
    const result = await BaserowNode.run(mockContext(
      { operation: "field_get_many", table_id: "42" }, creds));
    expect(result.fields).toHaveLength(2);
  });

  it("catches a duplicate filter at build time", () => {
    const issues = BaserowNode.validate!({
      operation: "row_get_many",
      filters: [{ column: "A", operator: "eq", value: 1 }, { column: "A", operator: "eq", value: 2 }],
    });
    expect(issues[0].detail).toContain("repeats the same field and operator");
  });

  it("normalizes Baserow error codes", () => {
    const norm = (m: string) => BaserowNode.normalizeError!({
      error: new Error(m), step: { node_type: "baserow" }, input: {}, context: {} as any,
    });
    expect(norm("Baserow API error (401): x")).toContain("rejected the token");
    expect(norm("ERROR_FILTER_FIELD_NOT_FOUND")).toContain("field that does not exist");
  });
});
