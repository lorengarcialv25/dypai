import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";

// ─── Helpers ─────────────────────────────────────────────────────

const GRAPHQL_URL = "https://api.linear.app/graphql";

async function linearApi(token: string, query: string, variables?: Record<string, any>): Promise<any> {
  const response = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      Authorization: token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });

  const data = (await response.json()) as any;

  if (data.errors?.length) {
    throw new Error(`Linear API error: ${data.errors[0].message}`);
  }

  return data.data;
}

// ─── Node Definition ─────────────────────────────────────────────

export const LinearNode = defineNode({
  type: "linear",
  displayName: "Linear",
  description: "Manage issues, projects, and teams in Linear.",
  icon: "https://static.dypai.es/icons/linear.svg",
  logo_url: "https://static.dypai.es/icons/linear.svg",
  color: "#5E6AD2",
  version: "1.0.0",
  category: "Development",
  callableByAgent: true,

  credentials: { type: "linear", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Issue", value: "issue" },
        { name: "Comment", value: "comment" },
        { name: "Project", value: "project" },
        { name: "Team", value: "team" },
      ],
      default: "issue",
      required: true,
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
        { name: "Delete", value: "delete_issue" },
      ],
      default: "get_issues",
      required: true,
      displayOptions: { show: { resource: ["issue"] } },
    },
    // ── Comment operations ───────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [{ name: "Create", value: "create_comment" }],
      default: "create_comment",
      required: true,
      displayOptions: { show: { resource: ["comment"] } },
    },
    // ── Project operations ───────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Many", value: "get_projects" },
        { name: "Get", value: "get_project" },
      ],
      default: "get_projects",
      required: true,
      displayOptions: { show: { resource: ["project"] } },
    },
    // ── Team operations ──────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [{ name: "Get Many", value: "get_teams" }],
      default: "get_teams",
      required: true,
      displayOptions: { show: { resource: ["team"] } },
    },
    // ── Params ───────────────────────────────────────────
    {
      name: "team_id",
      displayName: "Team ID",
      type: "string",
      required: true,
      description: "Linear team ID.",
      displayOptions: { show: { operation: ["create_issue"] } },
    },
    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_issue"] } },
    },
    {
      name: "description",
      displayName: "Description",
      type: "string",
      required: false,
      description: "Markdown description.",
      displayOptions: { show: { operation: ["create_issue", "update_issue"] } },
    },
    {
      name: "issue_id",
      displayName: "Issue ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_issue", "update_issue", "delete_issue", "create_comment"] } },
    },
    {
      name: "project_id",
      displayName: "Project ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_project"] } },
    },
    {
      name: "priority",
      displayName: "Priority",
      type: "options",
      options: [
        { name: "No priority", value: 0 },
        { name: "Urgent", value: 1 },
        { name: "High", value: 2 },
        { name: "Medium", value: 3 },
        { name: "Low", value: 4 },
      ],
      required: false,
      displayOptions: { show: { operation: ["create_issue", "update_issue"] } },
    },
    {
      name: "state_id",
      displayName: "State ID",
      type: "string",
      required: false,
      description: "Workflow state ID (e.g. 'In Progress', 'Done').",
      displayOptions: { show: { operation: ["create_issue", "update_issue"] } },
    },
    {
      name: "assignee_id",
      displayName: "Assignee ID",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_issue", "update_issue"] } },
    },
    {
      name: "comment_body",
      displayName: "Comment",
      type: "string",
      required: true,
      description: "Comment text (Markdown supported).",
      displayOptions: { show: { operation: ["create_comment"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["get_issues", "get_projects", "get_teams"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation } = ctx.input;
    const token = ctx.credentials.apiKey || ctx.credentials.token || "";

    switch (operation) {
      case "create_issue": {
        const { team_id, title, description, priority, state_id, assignee_id } = ctx.input;
        const input: any = { teamId: team_id, title };
        if (description) input.description = description;
        if (priority !== undefined && priority !== null) input.priority = priority;
        if (state_id) input.stateId = state_id;
        if (assignee_id) input.assigneeId = assignee_id;

        const data = await linearApi(token, `
          mutation($input: IssueCreateInput!) {
            issueCreate(input: $input) {
              success
              issue { id identifier title url state { name } priority assignee { name } }
            }
          }
        `, { input });
        return data.issueCreate.issue;
      }

      case "get_issue": {
        const data = await linearApi(token, `
          query($id: String!) {
            issue(id: $id) {
              id identifier title description url priority
              state { id name } assignee { id name } project { id name }
              createdAt updatedAt
            }
          }
        `, { id: ctx.input.issue_id });
        return data.issue;
      }

      case "get_issues": {
        const data = await linearApi(token, `
          query($first: Int) {
            issues(first: $first, orderBy: updatedAt) {
              nodes {
                id identifier title url priority
                state { name } assignee { name } project { name }
                createdAt updatedAt
              }
            }
          }
        `, { first: ctx.input.limit || 50 });
        return data.issues.nodes;
      }

      case "update_issue": {
        const { issue_id, title, description, priority, state_id, assignee_id } = ctx.input;
        const input: any = {};
        if (title) input.title = title;
        if (description !== undefined) input.description = description;
        if (priority !== undefined && priority !== null) input.priority = priority;
        if (state_id) input.stateId = state_id;
        if (assignee_id) input.assigneeId = assignee_id;

        const data = await linearApi(token, `
          mutation($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) {
              success
              issue { id identifier title url state { name } priority }
            }
          }
        `, { id: issue_id, input });
        return data.issueUpdate.issue;
      }

      case "delete_issue": {
        const data = await linearApi(token, `
          mutation($id: String!) {
            issueDelete(id: $id) { success }
          }
        `, { id: ctx.input.issue_id });
        return { deleted: data.issueDelete.success };
      }

      case "create_comment": {
        const data = await linearApi(token, `
          mutation($input: CommentCreateInput!) {
            commentCreate(input: $input) {
              success
              comment { id body createdAt user { name } }
            }
          }
        `, { input: { issueId: ctx.input.issue_id, body: ctx.input.comment_body } });
        return data.commentCreate.comment;
      }

      case "get_projects": {
        const data = await linearApi(token, `
          query($first: Int) {
            projects(first: $first, orderBy: updatedAt) {
              nodes { id name description state url createdAt updatedAt }
            }
          }
        `, { first: ctx.input.limit || 50 });
        return data.projects.nodes;
      }

      case "get_project": {
        const data = await linearApi(token, `
          query($id: String!) {
            project(id: $id) {
              id name description state url
              teams { nodes { id name } }
              issues { nodes { id identifier title state { name } } }
              createdAt updatedAt
            }
          }
        `, { id: ctx.input.project_id });
        return data.project;
      }

      case "get_teams": {
        const data = await linearApi(token, `
          query {
            teams {
              nodes { id name key description
                states { nodes { id name } }
                members { nodes { id name email } }
              }
            }
          }
        `);
        return data.teams.nodes;
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("authentication")) return "Invalid Linear API key. Check your credentials.";
    if (msg.includes("not found")) return "Resource not found. Check the ID.";
    return msg;
  },
});
