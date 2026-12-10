import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// The connector runtime handles transport (auth, retry, timeout, SSRF host
// guard) and adds Content-Type only when there's a JSON body — matching the
// original helper (no Content-Type on bodyless GETs). isError reproduces
// GitHub's `message`-or-raw-text error format; mapResponse keeps 204 -> { ok }.
const GITHUB_SPEC: ConnectorSpec = {
  name: "GitHub",
  baseUrl: "https://api.github.com",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "DYPAI-Engine",
  },
  isError: (res) => {
    if (res.ok) return null;
    const detail = res.body && typeof res.body === "object"
      ? (res.body.message || JSON.stringify(res.body))
      : res.body;
    return `GitHub API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 ? { ok: true } : body),
};

async function githubApi(
  token: string,
  method: string,
  path: string,
  body?: any,
): Promise<any> {
  return callConnector(GITHUB_SPEC, { method, path, body }, { token });
}

// ─── Node Definition ─────────────────────────────────────────────

export const GitHubNode = defineNode({
  type: "github",
  displayName: "GitHub",
  description: "Manage repositories, issues, pull requests, and releases on GitHub.",
  icon: "https://static.dypai.es/icons/github_light.svg",
  logo_url: "https://static.dypai.es/icons/github_light.svg",
  logo_url_dark: "https://static.dypai.es/icons/github_dark.svg",
  color: "#24292e",
  version: "1.0.0",
  category: "Development",
  callableByAgent: true,

  credentials: { type: "github", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Issue", value: "issue" },
        { name: "Repository", value: "repo" },
        { name: "Pull Request", value: "pr" },
        { name: "Release", value: "release" },
        { name: "Workflow", value: "workflow" },
      ],
      default: "issue",
      required: true,
    },
    {
      name: "owner",
      displayName: "Owner",
      type: "string",
      required: true,
      description: "Repository owner (user or org).",
    },
    {
      name: "repo",
      displayName: "Repository",
      type: "string",
      required: true,
      description: "Repository name.",
    },
    // ── Issue operations ─────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_issue" },
        { name: "Get", value: "get_issue" },
        { name: "Get Many", value: "get_issues" },
        { name: "Update", value: "update_issue" },
        { name: "Add Comment", value: "add_comment" },
        { name: "Lock", value: "lock_issue" },
      ],
      default: "get_issues",
      required: true,
      displayOptions: { show: { resource: ["issue"] } },
    },
    // ── Repo operations ──────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get", value: "get_repo" },
        { name: "Get Issues", value: "repo_issues" },
        { name: "Get Pull Requests", value: "repo_prs" },
      ],
      default: "get_repo",
      required: true,
      displayOptions: { show: { resource: ["repo"] } },
    },
    // ── PR operations ────────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_pr" },
        { name: "Get", value: "get_pr" },
        { name: "Get Many", value: "get_prs" },
        { name: "Update", value: "update_pr" },
        { name: "Merge", value: "merge_pr" },
      ],
      default: "get_prs",
      required: true,
      displayOptions: { show: { resource: ["pr"] } },
    },
    // ── Release operations ───────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_release" },
        { name: "Get", value: "get_release" },
        { name: "Get Many", value: "get_releases" },
        { name: "Delete", value: "delete_release" },
      ],
      default: "get_releases",
      required: true,
      displayOptions: { show: { resource: ["release"] } },
    },
    // ── Workflow operations ───────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "List", value: "list_workflows" },
        { name: "Dispatch", value: "dispatch_workflow" },
      ],
      default: "list_workflows",
      required: true,
      displayOptions: { show: { resource: ["workflow"] } },
    },
    // ── Issue params ─────────────────────────────────────
    {
      name: "issue_number",
      displayName: "Issue Number",
      type: "number",
      required: true,
      displayOptions: { show: { operation: ["get_issue", "update_issue", "add_comment", "lock_issue"] } },
    },
    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_issue", "create_pr", "create_release"] } },
    },
    {
      name: "body",
      displayName: "Body",
      type: "string",
      required: false,
      description: "Description or body text.",
      displayOptions: { show: { operation: ["create_issue", "update_issue", "add_comment", "create_pr", "create_release"] } },
    },
    {
      name: "labels",
      displayName: "Labels",
      type: "string",
      required: false,
      description: "Comma-separated label names.",
      displayOptions: { show: { operation: ["create_issue", "update_issue"] } },
    },
    {
      name: "assignees",
      displayName: "Assignees",
      type: "string",
      required: false,
      description: "Comma-separated usernames.",
      displayOptions: { show: { operation: ["create_issue", "update_issue"] } },
    },
    {
      name: "state",
      displayName: "State",
      type: "options",
      options: [
        { name: "Open", value: "open" },
        { name: "Closed", value: "closed" },
      ],
      required: false,
      displayOptions: { show: { operation: ["update_issue", "get_issues", "repo_issues", "get_prs", "repo_prs"] } },
    },
    // ── PR params ────────────────────────────────────────
    {
      name: "pr_number",
      displayName: "PR Number",
      type: "number",
      required: true,
      displayOptions: { show: { operation: ["get_pr", "update_pr", "merge_pr"] } },
    },
    {
      name: "head",
      displayName: "Head Branch",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_pr"] } },
    },
    {
      name: "base",
      displayName: "Base Branch",
      type: "string",
      default: "main",
      required: true,
      displayOptions: { show: { operation: ["create_pr"] } },
    },
    // ── Release params ───────────────────────────────────
    {
      name: "tag_name",
      displayName: "Tag Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_release", "get_release"] } },
    },
    {
      name: "release_id",
      displayName: "Release ID",
      type: "number",
      required: true,
      displayOptions: { show: { operation: ["delete_release"] } },
    },
    {
      name: "draft",
      displayName: "Draft",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["create_release"] } },
    },
    {
      name: "prerelease",
      displayName: "Prerelease",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["create_release"] } },
    },
    // ── Workflow params ───────────────────────────────────
    {
      name: "workflow_id",
      displayName: "Workflow ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["dispatch_workflow"] } },
    },
    {
      name: "ref",
      displayName: "Branch/Tag",
      type: "string",
      default: "main",
      required: true,
      displayOptions: { show: { operation: ["dispatch_workflow"] } },
    },
    {
      name: "inputs",
      displayName: "Workflow Inputs",
      type: "json",
      required: false,
      displayOptions: { show: { operation: ["dispatch_workflow"] } },
    },
    // ── Common ───────────────────────────────────────────
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 30,
      displayOptions: { show: { operation: ["get_issues", "repo_issues", "get_prs", "repo_prs", "get_releases", "list_workflows"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, owner, repo } = ctx.input;
    const token = ctx.credentials.token || ctx.credentials.apiKey || ctx.credentials.accessToken || "";
    const r = `/repos/${owner}/${repo}`;

    switch (operation) {
      // ── Issues ───────────────────────────────────────────
      case "create_issue": {
        const { title, body, labels, assignees } = ctx.input;
        const payload: any = { title };
        if (body) payload.body = body;
        if (labels) payload.labels = labels.split(",").map((l: string) => l.trim());
        if (assignees) payload.assignees = assignees.split(",").map((a: string) => a.trim());
        return githubApi(token, "POST", `${r}/issues`, payload);
      }
      case "get_issue":
        return githubApi(token, "GET", `${r}/issues/${ctx.input.issue_number}`);
      case "get_issues": {
        const params = new URLSearchParams({ per_page: String(ctx.input.limit || 30) });
        if (ctx.input.state) params.set("state", ctx.input.state);
        return githubApi(token, "GET", `${r}/issues?${params}`);
      }
      case "update_issue": {
        const { issue_number, title, body, state, labels, assignees } = ctx.input;
        const payload: any = {};
        if (title) payload.title = title;
        if (body !== undefined) payload.body = body;
        if (state) payload.state = state;
        if (labels) payload.labels = labels.split(",").map((l: string) => l.trim());
        if (assignees) payload.assignees = assignees.split(",").map((a: string) => a.trim());
        return githubApi(token, "PATCH", `${r}/issues/${issue_number}`, payload);
      }
      case "add_comment":
        return githubApi(token, "POST", `${r}/issues/${ctx.input.issue_number}/comments`, { body: ctx.input.body });
      case "lock_issue":
        await githubApi(token, "PUT", `${r}/issues/${ctx.input.issue_number}/lock`);
        return { locked: true, issue_number: ctx.input.issue_number };
      case "repo_issues": {
        const params = new URLSearchParams({ per_page: String(ctx.input.limit || 30) });
        if (ctx.input.state) params.set("state", ctx.input.state);
        return githubApi(token, "GET", `${r}/issues?${params}`);
      }

      // ── Repos ────────────────────────────────────────────
      case "get_repo":
        return githubApi(token, "GET", r);

      // ── PRs ──────────────────────────────────────────────
      case "create_pr": {
        const { title, body, head, base } = ctx.input;
        return githubApi(token, "POST", `${r}/pulls`, { title, body, head, base });
      }
      case "get_pr":
        return githubApi(token, "GET", `${r}/pulls/${ctx.input.pr_number}`);
      case "get_prs":
      case "repo_prs": {
        const params = new URLSearchParams({ per_page: String(ctx.input.limit || 30) });
        if (ctx.input.state) params.set("state", ctx.input.state);
        return githubApi(token, "GET", `${r}/pulls?${params}`);
      }
      case "update_pr": {
        const { pr_number, title, body, state } = ctx.input;
        const payload: any = {};
        if (title) payload.title = title;
        if (body !== undefined) payload.body = body;
        if (state) payload.state = state;
        return githubApi(token, "PATCH", `${r}/pulls/${pr_number}`, payload);
      }
      case "merge_pr":
        return githubApi(token, "PUT", `${r}/pulls/${ctx.input.pr_number}/merge`);

      // ── Releases ─────────────────────────────────────────
      case "create_release": {
        const { tag_name, title, body, draft, prerelease } = ctx.input;
        return githubApi(token, "POST", `${r}/releases`, {
          tag_name, name: title, body, draft: !!draft, prerelease: !!prerelease,
        });
      }
      case "get_release":
        return githubApi(token, "GET", `${r}/releases/tags/${ctx.input.tag_name}`);
      case "get_releases":
        return githubApi(token, "GET", `${r}/releases?per_page=${ctx.input.limit || 30}`);
      case "delete_release":
        return githubApi(token, "DELETE", `${r}/releases/${ctx.input.release_id}`);

      // ── Workflows ────────────────────────────────────────
      case "list_workflows":
        return githubApi(token, "GET", `${r}/actions/workflows?per_page=${ctx.input.limit || 30}`);
      case "dispatch_workflow": {
        const inputs = ctx.input.inputs ? (typeof ctx.input.inputs === "string" ? JSON.parse(ctx.input.inputs) : ctx.input.inputs) : {};
        await githubApi(token, "POST", `${r}/actions/workflows/${ctx.input.workflow_id}/dispatches`, {
          ref: ctx.input.ref || "main", inputs,
        });
        return { dispatched: true, workflow_id: ctx.input.workflow_id };
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Invalid GitHub token. Check your credentials.";
    if (msg.includes("403")) return "GitHub token lacks permissions. Check token scopes.";
    if (msg.includes("404")) return "Repository or resource not found. Check owner/repo.";
    if (msg.includes("422")) return `GitHub validation error: ${msg}`;
    return msg;
  },
});
