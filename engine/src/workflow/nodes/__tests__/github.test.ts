import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { GitHubNode } from "../github";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(status === 204 ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("GitHub Node", () => {
  const creds = { credentials: { token: "ghp_test123" } };

  it("creates an issue", async () => {
    const spy = mockFetch({ number: 42, title: "Bug report", html_url: "https://github.com/org/repo/issues/42" });
    const ctx = mockContext(
      { resource: "issue", operation: "create_issue", owner: "org", repo: "myrepo", title: "Bug report", body: "Details here", labels: "bug,urgent" },
      creds
    );
    const result = await GitHubNode.run(ctx);
    expect(result.number).toBe(42);
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.github.com/repos/org/myrepo/issues");
    expect(opts.method).toBe("POST");
    const body = JSON.parse(opts.body);
    expect(body.title).toBe("Bug report");
    expect(body.labels).toEqual(["bug", "urgent"]);
  });

  it("gets issues with state filter", async () => {
    const spy = mockFetch([{ number: 1 }, { number: 2 }]);
    const ctx = mockContext(
      { resource: "issue", operation: "get_issues", owner: "org", repo: "repo", state: "open", limit: 10 },
      creds
    );
    const result = await GitHubNode.run(ctx);
    expect(result).toHaveLength(2);
    expect(spy.mock.calls[0][0]).toContain("state=open");
    expect(spy.mock.calls[0][0]).toContain("per_page=10");
  });

  it("adds comment to issue", async () => {
    const spy = mockFetch({ id: 123, body: "Nice!" });
    const ctx = mockContext(
      { resource: "issue", operation: "add_comment", owner: "org", repo: "repo", issue_number: 42, body: "Nice!" },
      creds
    );
    await GitHubNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("/issues/42/comments");
    expect(JSON.parse(spy.mock.calls[0][1].body).body).toBe("Nice!");
  });

  it("creates a pull request", async () => {
    const spy = mockFetch({ number: 10, html_url: "https://github.com/org/repo/pull/10" });
    const ctx = mockContext(
      { resource: "pr", operation: "create_pr", owner: "org", repo: "repo", title: "Feature X", body: "Adds X", head: "feature/x", base: "main" },
      creds
    );
    const result = await GitHubNode.run(ctx);
    expect(result.number).toBe(10);
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.head).toBe("feature/x");
    expect(body.base).toBe("main");
  });

  it("creates a release", async () => {
    const spy = mockFetch({ id: 1, tag_name: "v1.0.0" });
    const ctx = mockContext(
      { resource: "release", operation: "create_release", owner: "org", repo: "repo", tag_name: "v1.0.0", title: "Release 1.0", draft: false, prerelease: false },
      creds
    );
    await GitHubNode.run(ctx);
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.tag_name).toBe("v1.0.0");
    expect(body.name).toBe("Release 1.0");
  });

  it("dispatches a workflow", async () => {
    const spy = mockFetch({}, 204);
    const ctx = mockContext(
      { resource: "workflow", operation: "dispatch_workflow", owner: "org", repo: "repo", workflow_id: "build.yml", ref: "main", inputs: { env: "prod" } },
      creds
    );
    const result = await GitHubNode.run(ctx);
    expect(result.dispatched).toBe(true);
    expect(spy.mock.calls[0][0]).toContain("/actions/workflows/build.yml/dispatches");
  });

  it("uses correct auth header", async () => {
    const spy = mockFetch({ id: 1 });
    const ctx = mockContext(
      { resource: "repo", operation: "get_repo", owner: "org", repo: "repo" },
      creds
    );
    await GitHubNode.run(ctx);
    expect(spy.mock.calls[0][1].headers.Authorization).toBe("Bearer ghp_test123");
  });
});
