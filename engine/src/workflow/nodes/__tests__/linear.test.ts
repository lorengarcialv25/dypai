import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { LinearNode } from "../linear";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("Linear Node", () => {
  const creds = { credentials: { apiKey: "lin_api_test" } };

  it("creates an issue", async () => {
    const spy = mockFetch({ data: { issueCreate: { success: true, issue: { id: "iss_1", identifier: "ENG-42", title: "Bug", url: "https://linear.app/..." } } } });
    const ctx = mockContext(
      { resource: "issue", operation: "create_issue", team_id: "team_1", title: "Bug", description: "A bug", priority: 2 },
      creds
    );
    const result = await LinearNode.run(ctx);
    expect(result.identifier).toBe("ENG-42");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.linear.app/graphql");
    expect(opts.headers.Authorization).toBe("lin_api_test");
    const body = JSON.parse(opts.body);
    expect(body.query).toContain("issueCreate");
    expect(body.variables.input.teamId).toBe("team_1");
    expect(body.variables.input.priority).toBe(2);
  });

  it("gets issues list", async () => {
    const spy = mockFetch({ data: { issues: { nodes: [{ id: "1", identifier: "ENG-1" }, { id: "2", identifier: "ENG-2" }] } } });
    const ctx = mockContext(
      { resource: "issue", operation: "get_issues", limit: 10 },
      creds
    );
    const result = await LinearNode.run(ctx);
    expect(result).toHaveLength(2);
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.variables.first).toBe(10);
  });

  it("creates a comment", async () => {
    const spy = mockFetch({ data: { commentCreate: { success: true, comment: { id: "c1", body: "LGTM" } } } });
    const ctx = mockContext(
      { resource: "comment", operation: "create_comment", issue_id: "iss_1", comment_body: "LGTM" },
      creds
    );
    const result = await LinearNode.run(ctx);
    expect(result.body).toBe("LGTM");
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.variables.input.issueId).toBe("iss_1");
  });

  it("gets teams", async () => {
    const spy = mockFetch({ data: { teams: { nodes: [{ id: "t1", name: "Engineering" }] } } });
    const ctx = mockContext(
      { resource: "team", operation: "get_teams" },
      creds
    );
    const result = await LinearNode.run(ctx);
    expect(result[0].name).toBe("Engineering");
  });

  it("throws on GraphQL error", async () => {
    mockFetch({ errors: [{ message: "Authentication required" }] });
    const ctx = mockContext(
      { resource: "issue", operation: "get_issues", limit: 10 },
      creds
    );
    await expect(LinearNode.run(ctx)).rejects.toThrow("Authentication required");
  });
});
