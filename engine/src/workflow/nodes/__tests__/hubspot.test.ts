import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { HubSpotNode } from "../hubspot";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(status === 204 ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("HubSpot Node", () => {
  const creds = { credentials: { token: "pat-test-123" } };

  it("creates a contact", async () => {
    const spy = mockFetch({ id: "501", properties: { email: "john@test.com" } });
    const ctx = mockContext(
      { resource: "contacts", operation: "create", properties: { email: "john@test.com", firstname: "John" } },
      creds
    );
    const result = await HubSpotNode.run(ctx);
    expect(result.id).toBe("501");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.hubapi.com/crm/v3/objects/contacts");
    expect(opts.method).toBe("POST");
    expect(opts.headers.Authorization).toBe("Bearer pat-test-123");
  });

  it("gets deals with limit", async () => {
    const spy = mockFetch({ results: [{ id: "d1" }] });
    const ctx = mockContext(
      { resource: "deals", operation: "get_many", limit: 5 },
      creds
    );
    await HubSpotNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("/crm/v3/objects/deals");
    expect(spy.mock.calls[0][0]).toContain("limit=5");
  });

  it("updates a ticket", async () => {
    const spy = mockFetch({ id: "t1", properties: { subject: "Updated" } });
    const ctx = mockContext(
      { resource: "tickets", operation: "update", object_id: "t1", properties: { subject: "Updated" } },
      creds
    );
    await HubSpotNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("/crm/v3/objects/tickets/t1");
    expect(spy.mock.calls[0][1].method).toBe("PATCH");
  });

  it("deletes a company", async () => {
    const spy = mockFetch({}, 204);
    const ctx = mockContext(
      { resource: "companies", operation: "delete", object_id: "c1" },
      creds
    );
    await HubSpotNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("/crm/v3/objects/companies/c1");
    expect(spy.mock.calls[0][1].method).toBe("DELETE");
  });

  it("searches contacts", async () => {
    const spy = mockFetch({ results: [{ id: "1", properties: { email: "test@test.com" } }] });
    const ctx = mockContext(
      { resource: "contacts", operation: "search", query: "test@test.com", limit: 10 },
      creds
    );
    await HubSpotNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("/crm/v3/objects/contacts/search");
    expect(spy.mock.calls[0][1].method).toBe("POST");
  });
});
