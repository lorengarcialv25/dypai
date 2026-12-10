import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { ClickUpNode } from "../clickup";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("ClickUp Node", () => {
  const creds = { credentials: { accessToken: "pk_123_ABC" } };

  it("sends the token raw in Authorization (no Bearer prefix)", async () => {
    const spy = mockFetch({ teams: [{ id: "111", name: "My Workspace" }] });
    const ctx = mockContext({ resource: "workspace", operation: "workspace_get_many" }, creds);
    const result = await ClickUpNode.run(ctx);

    expect(result.teams).toHaveLength(1);
    expect(result.total).toBe(1);
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.clickup.com/api/v2/team");
    expect(opts.headers.Authorization).toBe("pk_123_ABC");
  });

  it("creates a task with assignees, tags and converted dates", async () => {
    const spy = mockFetch({ id: "abc123", name: "Fix login" });
    const ctx = mockContext(
      {
        resource: "task",
        operation: "task_create",
        list_id: "900",
        name: "Fix login",
        description: "Users cannot sign in",
        assignees: "183,184",
        tags: "bug, urgent",
        priority: "1",
        due_date: "2026-08-10T12:00:00Z",
        time_estimate: 90,
      },
      creds
    );
    const result = await ClickUpNode.run(ctx);

    expect(result.id).toBe("abc123");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.clickup.com/api/v2/list/900/task");
    expect(opts.method).toBe("POST");

    const body = JSON.parse(opts.body);
    expect(body.name).toBe("Fix login");
    expect(body.content).toBe("Users cannot sign in");
    expect(body.assignees).toEqual([183, 184]);
    expect(body.tags).toEqual(["bug", "urgent"]);
    expect(body.priority).toBe(1);
    expect(body.due_date).toBe(Date.parse("2026-08-10T12:00:00Z"));
    expect(body.time_estimate).toBe(90 * 60_000);
  });

  it("sends markdown_content instead of content when markdown is on", async () => {
    const spy = mockFetch({ id: "abc123" });
    const ctx = mockContext(
      { resource: "task", operation: "task_create", list_id: "900", name: "Doc", description: "# Title", markdown: true },
      creds
    );
    await ClickUpNode.run(ctx);

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.markdown_content).toBe("# Title");
    expect(body.content).toBeUndefined();
  });

  it("merges additional_fields over the explicit body", async () => {
    const spy = mockFetch({ id: "abc123" });
    const ctx = mockContext(
      {
        resource: "task",
        operation: "task_create",
        list_id: "900",
        name: "Task",
        additional_fields: '{"points":5,"priority":4}',
      },
      creds
    );
    await ClickUpNode.run(ctx);

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.points).toBe(5);
    expect(body.priority).toBe(4);
  });

  it("splits add/remove assignees into ClickUp's add/rem shape on update", async () => {
    const spy = mockFetch({ id: "abc123" });
    const ctx = mockContext(
      { resource: "task", operation: "task_update", task_id: "abc123", add_assignees: "1", remove_assignees: "2,3" },
      creds
    );
    await ClickUpNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.clickup.com/api/v2/task/abc123");
    expect(opts.method).toBe("PUT");
    expect(JSON.parse(opts.body).assignees).toEqual({ add: [1], rem: [2, 3] });
  });

  it("applies filters and the limit when listing tasks", async () => {
    const spy = mockFetch({ tasks: [{ id: "t1" }, { id: "t2" }, { id: "t3" }] });
    const ctx = mockContext(
      {
        resource: "task",
        operation: "task_get_many",
        list_id: "900",
        statuses: "open,in progress",
        include_closed: true,
        limit: 2,
      },
      creds
    );
    const result = await ClickUpNode.run(ctx);

    expect(result.tasks).toHaveLength(2);
    expect(result.total).toBe(2);
    const url = spy.mock.calls[0][0];
    expect(url).toContain("/list/900/task");
    expect(url).toContain("include_closed=true");
    expect(url).toContain("statuses=open%2Cin+progress");
  });

  it("creates a folderless list under the space", async () => {
    const spy = mockFetch({ id: "l1", name: "Backlog" });
    const ctx = mockContext(
      { resource: "list", operation: "list_create", list_parent: "space", space_id: "s1", name: "Backlog" },
      creds
    );
    await ClickUpNode.run(ctx);

    expect(spy.mock.calls[0][0]).toBe("https://api.clickup.com/api/v2/space/s1/list");
  });

  it("creates a list inside a folder", async () => {
    const spy = mockFetch({ id: "l1" });
    const ctx = mockContext(
      { resource: "list", operation: "list_create", list_parent: "folder", folder_id: "f1", name: "Sprint 4" },
      creds
    );
    await ClickUpNode.run(ctx);

    expect(spy.mock.calls[0][0]).toBe("https://api.clickup.com/api/v2/folder/f1/list");
  });

  it("posts a comment on the chosen target type", async () => {
    const spy = mockFetch({ id: "c1", hist_id: "h1" });
    const ctx = mockContext(
      {
        resource: "comment",
        operation: "comment_create",
        comment_on: "task",
        comment_target_id: "abc123",
        comment_text: "On it",
        assignee: "183",
      },
      creds
    );
    await ClickUpNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.clickup.com/api/v2/task/abc123/comment");
    const body = JSON.parse(opts.body);
    expect(body.comment_text).toBe("On it");
    expect(body.assignee).toBe(183);
  });

  it("converts duration to milliseconds and unwraps `data` for time entries", async () => {
    const spy = mockFetch({ data: { id: "te1", duration: 5_400_000 } });
    const ctx = mockContext(
      {
        resource: "time_entry",
        operation: "time_entry_create",
        team_id: "111",
        task_id: "abc123",
        start: "2026-08-04T09:00:00Z",
        duration: 90,
        billable: true,
      },
      creds
    );
    const result = await ClickUpNode.run(ctx);

    expect(result.id).toBe("te1");
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.tid).toBe("abc123");
    expect(body.duration).toBe(90 * 60_000);
    expect(body.start).toBe(Date.parse("2026-08-04T09:00:00Z"));
    expect(body.billable).toBe(true);
  });

  it("reports no running timer instead of returning null", async () => {
    mockFetch({ data: null });
    const ctx = mockContext(
      { resource: "time_entry", operation: "time_entry_get_running", team_id: "111" },
      creds
    );
    expect(await ClickUpNode.run(ctx)).toEqual({ running: false });
  });

  it("throws a clear error when stopping with no timer running", async () => {
    mockFetch({ data: null });
    const ctx = mockContext({ resource: "time_entry", operation: "time_entry_stop", team_id: "111" }, creds);
    await expect(ClickUpNode.run(ctx)).rejects.toThrow("No running timer to stop.");
  });

  it("wraps the custom field value and parses JSON", async () => {
    const spy = mockFetch({});
    const ctx = mockContext(
      { resource: "task", operation: "task_set_custom_field", task_id: "abc123", field_id: "f9", field_value: "42" },
      creds
    );
    await ClickUpNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.clickup.com/api/v2/task/abc123/field/f9");
    expect(JSON.parse(opts.body)).toEqual({ value: 42 });
  });

  it("keeps a non-JSON custom field value as text", async () => {
    const spy = mockFetch({});
    const ctx = mockContext(
      { resource: "task", operation: "task_set_custom_field", task_id: "abc123", field_id: "f9", field_value: "in review" },
      creds
    );
    await ClickUpNode.run(ctx);

    expect(JSON.parse(spy.mock.calls[0][1].body)).toEqual({ value: "in review" });
  });

  it("url-encodes tag names when tagging a task", async () => {
    const spy = mockFetch({});
    const ctx = mockContext(
      { resource: "tag", operation: "tag_add_to_task", task_id: "abc123", tag_name: "needs review" },
      creds
    );
    const result = await ClickUpNode.run(ctx);

    expect(result).toEqual({ ok: true, id: "abc123", name: "needs review" });
    expect(spy.mock.calls[0][0]).toBe("https://api.clickup.com/api/v2/task/abc123/tag/needs%20review");
  });

  it("surfaces ClickUp's err/ECODE envelope", async () => {
    mockFetch({ err: "Team not authorized", ECODE: "OAUTH_027" }, 401);
    const ctx = mockContext({ resource: "workspace", operation: "workspace_get_many" }, creds);
    await expect(ClickUpNode.run(ctx)).rejects.toThrow("Team not authorized (OAUTH_027)");
  });

  it("normalizes auth and rate-limit errors", () => {
    const norm = (message: string) =>
      ClickUpNode.normalizeError!({
        error: new Error(message),
        step: { node_type: "clickup" },
        input: {},
        context: {} as any,
      });

    expect(norm("ClickUp API error (401): nope")).toContain("Invalid ClickUp token");
    expect(norm("ClickUp API error (429): slow down")).toContain("rate limit");
  });

  describe("validate()", () => {
    it("requires at least one field to change on task_update", () => {
      const issues = ClickUpNode.validate!({ operation: "task_update", task_id: "abc123" });
      expect(issues).toHaveLength(1);
      expect(issues[0].error).toBe("parameter_missing");
    });

    it("accepts task_update when a field is provided", () => {
      expect(ClickUpNode.validate!({ operation: "task_update", task_id: "abc123", status: "done" })).toEqual([]);
    });

    it("demands the ID matching list_parent", () => {
      expect(ClickUpNode.validate!({ operation: "list_create", list_parent: "space", name: "X" })[0].detail)
        .toContain("space_id");
      expect(ClickUpNode.validate!({ operation: "list_create", list_parent: "folder", name: "X" })[0].detail)
        .toContain("folder_id");
      expect(ClickUpNode.validate!({ operation: "list_create", list_parent: "space", space_id: "s1", name: "X" }))
        .toEqual([]);
    });

    it("rejects a tag rename that changes nothing", () => {
      const issues = ClickUpNode.validate!({ operation: "tag_update", tag_name: "bug", new_tag_name: "bug" });
      expect(issues[0].error).toBe("invalid_parameter");
    });
  });
});
