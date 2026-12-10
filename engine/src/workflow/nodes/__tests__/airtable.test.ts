import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { AirtableNode } from "../airtable";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("Airtable Node", () => {
  const creds = { credentials: { token: "patXXX.test" } };

  it("creates a record", async () => {
    const spy = mockFetch({ id: "rec123", fields: { Name: "John", Email: "john@test.com" } });
    const ctx = mockContext(
      { operation: "create", base_id: "appABC", table_name: "Contacts", fields: { Name: "John", Email: "john@test.com" } },
      creds
    );
    const result = await AirtableNode.run(ctx);
    expect(result.id).toBe("rec123");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.airtable.com/v0/appABC/Contacts");
    expect(opts.method).toBe("POST");
    expect(opts.headers.Authorization).toBe("Bearer patXXX.test");
    expect(JSON.parse(opts.body).fields.Name).toBe("John");
  });

  it("gets a record by ID", async () => {
    const spy = mockFetch({ id: "rec123", fields: { Name: "John" } });
    const ctx = mockContext(
      { operation: "get", base_id: "appABC", table_name: "Contacts", record_id: "rec123" },
      creds
    );
    const result = await AirtableNode.run(ctx);
    expect(result.id).toBe("rec123");
    expect(spy.mock.calls[0][0]).toContain("/appABC/Contacts/rec123");
  });

  it("lists records with formula filter", async () => {
    const spy = mockFetch({ records: [{ id: "rec1" }, { id: "rec2" }] });
    const ctx = mockContext(
      { operation: "list", base_id: "appABC", table_name: "Tasks", formula: "{Status} = 'Active'", limit: 10 },
      creds
    );
    const result = await AirtableNode.run(ctx);
    expect(result).toHaveLength(2);
    const url = spy.mock.calls[0][0];
    expect(url).toContain("filterByFormula=");
    expect(url).toContain("maxRecords=10");
  });

  it("lists records with sort", async () => {
    const spy = mockFetch({ records: [{ id: "rec1" }] });
    const ctx = mockContext(
      { operation: "list", base_id: "appABC", table_name: "Tasks", sort_field: "Created", sort_direction: "desc", limit: 5 },
      creds
    );
    await AirtableNode.run(ctx);
    const url = spy.mock.calls[0][0];
    expect(url).toContain("sort%5B0%5D%5Bfield%5D=Created");
    expect(url).toContain("sort%5B0%5D%5Bdirection%5D=desc");
  });

  it("updates a record", async () => {
    const spy = mockFetch({ id: "rec123", fields: { Status: "Done" } });
    const ctx = mockContext(
      { operation: "update", base_id: "appABC", table_name: "Tasks", record_id: "rec123", fields: { Status: "Done" } },
      creds
    );
    await AirtableNode.run(ctx);
    expect(spy.mock.calls[0][1].method).toBe("PATCH");
    expect(JSON.parse(spy.mock.calls[0][1].body).fields.Status).toBe("Done");
  });

  it("deletes a record", async () => {
    const spy = mockFetch({ id: "rec123", deleted: true });
    const ctx = mockContext(
      { operation: "delete", base_id: "appABC", table_name: "Tasks", record_id: "rec123" },
      creds
    );
    const result = await AirtableNode.run(ctx);
    expect(result.deleted).toBe(true);
    expect(spy.mock.calls[0][1].method).toBe("DELETE");
  });
});
