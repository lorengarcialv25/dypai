import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// The connector runtime handles transport (auth, retry, timeout, SSRF host
// guard). ClickUp sends the personal token raw in Authorization — no "Bearer"
// prefix — so this uses the `header` auth scheme instead of `bearer`.
// isError extracts ClickUp's { err, ECODE } error envelope.
const CLICKUP_SPEC: ConnectorSpec = {
  name: "ClickUp",
  baseUrl: "https://api.clickup.com/api/v2",
  auth: { type: "header", field: "accessToken", name: "Authorization" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    let detail: any = res.body;
    if (res.body && typeof res.body === "object") {
      detail = res.body.err || res.body.error || res.body.message || JSON.stringify(res.body);
      if (res.body.ECODE) detail = `${detail} (${res.body.ECODE})`;
    }
    return `ClickUp API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

async function clickupApi(
  token: string,
  method: string,
  path: string,
  body?: any,
  query?: Record<string, any>,
): Promise<any> {
  return callConnector(CLICKUP_SPEC, { method, path, body, query }, { accessToken: token });
}

/** ClickUp expects Unix milliseconds. Accepts an ISO string, ms number, or undefined. */
function toUnixMs(value: any): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") return value;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

/** "1,2,3" or [1,2,3] → [1,2,3]. ClickUp assignee/owner IDs are integers. */
function toIdArray(value: any): number[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const ids = raw.map((v) => parseInt(String(v).trim(), 10)).filter((n) => !Number.isNaN(n));
  return ids.length ? ids : undefined;
}

/** "a,b" or ["a","b"] → ["a","b"]. */
function toStringArray(value: any): string[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const out = raw.map((v) => String(v).trim()).filter(Boolean);
  return out.length ? out : undefined;
}

/** Parses a JSON param that may already be an object (agent) or a string (UI). */
function parseJson(value: any, field: string): any {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`'${field}' is not valid JSON.`);
  }
}

/** Drops undefined keys so ClickUp never receives explicit nulls. */
function compact<T extends Record<string, any>>(obj: T): Partial<T> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

/** Merges the `additional_fields` escape hatch over the explicit body. */
function withExtras(body: Record<string, any>, extras: any): Record<string, any> {
  const parsed = parseJson(extras, "additional_fields");
  return parsed && typeof parsed === "object" ? { ...body, ...parsed } : body;
}

/** ClickUp list endpoints return { key: [...] }; unwrap to { key, total }. */
function listResult(key: string, items: any[] | undefined, limit?: number) {
  const all = Array.isArray(items) ? items : [];
  const sliced = typeof limit === "number" && limit > 0 ? all.slice(0, limit) : all;
  return { [key]: sliced, total: sliced.length };
}

// ─── Node Definition ─────────────────────────────────────────────

export const ClickUpNode = defineNode({
  type: "clickup",
  displayName: "ClickUp",
  description: "Manage tasks, lists, folders, comments, checklists, time entries and goals in ClickUp.",
  icon: "https://static.dypai.es/icons/clickup.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/clickup.png?v=20260812",
  color: "#7B68EE",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "clickup", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Task", value: "task" },
        { name: "List", value: "list" },
        { name: "Folder", value: "folder" },
        { name: "Comment", value: "comment" },
        { name: "Checklist", value: "checklist" },
        { name: "Time Entry", value: "time_entry" },
        { name: "Goal", value: "goal" },
        { name: "Tag", value: "tag" },
        { name: "Workspace", value: "workspace" },
      ],
      default: "task",
      required: true,
    },

    // ── Operations per resource ──────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "task_create" },
        { name: "Get", value: "task_get" },
        { name: "Get Many", value: "task_get_many" },
        { name: "Update", value: "task_update" },
        { name: "Delete", value: "task_delete" },
        { name: "Set Custom Field", value: "task_set_custom_field" },
        { name: "Get Members", value: "task_get_members" },
      ],
      default: "task_create",
      required: true,
      displayOptions: { show: { resource: ["task"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "list_create" },
        { name: "Get", value: "list_get" },
        { name: "Get Many", value: "list_get_many" },
        { name: "Update", value: "list_update" },
        { name: "Delete", value: "list_delete" },
        { name: "Get Custom Fields", value: "list_get_fields" },
      ],
      default: "list_get_many",
      required: true,
      displayOptions: { show: { resource: ["list"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "folder_create" },
        { name: "Get", value: "folder_get" },
        { name: "Get Many", value: "folder_get_many" },
        { name: "Update", value: "folder_update" },
        { name: "Delete", value: "folder_delete" },
      ],
      default: "folder_get_many",
      required: true,
      displayOptions: { show: { resource: ["folder"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "comment_create" },
        { name: "Get Many", value: "comment_get_many" },
        { name: "Update", value: "comment_update" },
        { name: "Delete", value: "comment_delete" },
      ],
      default: "comment_create",
      required: true,
      displayOptions: { show: { resource: ["comment"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create Checklist", value: "checklist_create" },
        { name: "Update Checklist", value: "checklist_update" },
        { name: "Delete Checklist", value: "checklist_delete" },
        { name: "Create Item", value: "checklist_item_create" },
        { name: "Update Item", value: "checklist_item_update" },
        { name: "Delete Item", value: "checklist_item_delete" },
      ],
      default: "checklist_create",
      required: true,
      displayOptions: { show: { resource: ["checklist"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "time_entry_create" },
        { name: "Get", value: "time_entry_get" },
        { name: "Get Many", value: "time_entry_get_many" },
        { name: "Get Running", value: "time_entry_get_running" },
        { name: "Start", value: "time_entry_start" },
        { name: "Stop", value: "time_entry_stop" },
        { name: "Update", value: "time_entry_update" },
        { name: "Delete", value: "time_entry_delete" },
      ],
      default: "time_entry_get_many",
      required: true,
      displayOptions: { show: { resource: ["time_entry"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "goal_create" },
        { name: "Get", value: "goal_get" },
        { name: "Get Many", value: "goal_get_many" },
        { name: "Update", value: "goal_update" },
        { name: "Delete", value: "goal_delete" },
      ],
      default: "goal_get_many",
      required: true,
      displayOptions: { show: { resource: ["goal"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Space Tags", value: "tag_get_many" },
        { name: "Create Space Tag", value: "tag_create" },
        { name: "Update Space Tag", value: "tag_update" },
        { name: "Delete Space Tag", value: "tag_delete" },
        { name: "Add Tag to Task", value: "tag_add_to_task" },
        { name: "Remove Tag from Task", value: "tag_remove_from_task" },
      ],
      default: "tag_get_many",
      required: true,
      displayOptions: { show: { resource: ["tag"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Workspaces", value: "workspace_get_many" },
        { name: "Get Spaces", value: "workspace_get_spaces" },
        { name: "Get Space", value: "workspace_get_space" },
      ],
      default: "workspace_get_many",
      required: true,
      displayOptions: { show: { resource: ["workspace"] } },
    },

    // ── IDs ──────────────────────────────────────────────
    {
      name: "team_id",
      displayName: "Workspace ID",
      type: "string",
      required: true,
      description: "ClickUp Workspace (team) ID. Get it with resource=Workspace, operation=Get Workspaces.",
      displayOptions: {
        show: {
          operation: [
            "workspace_get_spaces",
            "goal_create",
            "goal_get_many",
            "time_entry_create",
            "time_entry_get",
            "time_entry_get_many",
            "time_entry_get_running",
            "time_entry_start",
            "time_entry_stop",
            "time_entry_update",
            "time_entry_delete",
          ],
        },
      },
    },
    {
      name: "space_id",
      displayName: "Space ID",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: [
            "workspace_get_space",
            "folder_create",
            "folder_get_many",
            "tag_get_many",
            "tag_create",
            "tag_update",
            "tag_delete",
          ],
        },
      },
    },
    {
      name: "folder_id",
      displayName: "Folder ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["folder_get", "folder_update", "folder_delete"] } },
    },
    {
      name: "list_id",
      displayName: "List ID",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: [
            "task_create",
            "task_get_many",
            "list_get",
            "list_update",
            "list_delete",
            "list_get_fields",
          ],
        },
      },
    },
    {
      name: "task_id",
      displayName: "Task ID",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: [
            "task_get",
            "task_update",
            "task_delete",
            "task_set_custom_field",
            "task_get_members",
            "checklist_create",
            "tag_add_to_task",
            "tag_remove_from_task",
            "time_entry_create",
            "time_entry_start",
          ],
        },
      },
    },
    {
      name: "checklist_id",
      displayName: "Checklist ID",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: [
            "checklist_update",
            "checklist_delete",
            "checklist_item_create",
            "checklist_item_update",
            "checklist_item_delete",
          ],
        },
      },
    },
    {
      name: "checklist_item_id",
      displayName: "Checklist Item ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["checklist_item_update", "checklist_item_delete"] } },
    },
    {
      name: "comment_id",
      displayName: "Comment ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["comment_update", "comment_delete"] } },
    },
    {
      name: "goal_id",
      displayName: "Goal ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["goal_get", "goal_update", "goal_delete"] } },
    },
    {
      name: "time_entry_id",
      displayName: "Time Entry ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["time_entry_get", "time_entry_update", "time_entry_delete"] } },
    },

    // ── Task fields ──────────────────────────────────────
    {
      name: "name",
      displayName: "Name",
      type: "string",
      required: true,
      description: "Name of the task, list, folder, checklist, item or goal.",
      displayOptions: {
        show: {
          operation: [
            "task_create",
            "list_create",
            "folder_create",
            "checklist_create",
            "checklist_item_create",
            "goal_create",
          ],
        },
      },
    },
    {
      name: "name",
      displayName: "Name",
      type: "string",
      required: false,
      description: "New name. Leave empty to keep the current one.",
      displayOptions: {
        show: {
          operation: [
            "task_update",
            "list_update",
            "folder_update",
            "checklist_update",
            "checklist_item_update",
            "goal_update",
          ],
        },
      },
    },
    {
      name: "description",
      displayName: "Description",
      type: "string",
      required: false,
      typeOptions: { rows: 4 },
      description: "Task/list description. Sent as ClickUp `content`.",
      displayOptions: { show: { operation: ["task_create", "task_update", "list_create", "list_update", "goal_create", "goal_update"] } },
    },
    {
      name: "markdown",
      displayName: "Description Is Markdown",
      type: "boolean",
      default: false,
      description: "Send the description as `markdown_content` instead of plain `content`.",
      displayOptions: { show: { operation: ["task_create", "task_update"] } },
    },
    {
      name: "status",
      displayName: "Status",
      type: "string",
      required: false,
      description: "Status name as defined in the list (e.g. \"in progress\").",
      displayOptions: { show: { operation: ["task_create", "task_update", "list_create"] } },
    },
    {
      name: "priority",
      displayName: "Priority",
      type: "options",
      options: [
        { name: "Urgent", value: "1" },
        { name: "High", value: "2" },
        { name: "Normal", value: "3" },
        { name: "Low", value: "4" },
      ],
      required: false,
      displayOptions: { show: { operation: ["task_create", "task_update", "list_create", "list_update"] } },
    },
    {
      name: "assignees",
      displayName: "Assignees",
      type: "string",
      required: false,
      description: "Comma-separated ClickUp user IDs (e.g. \"183,184\").",
      displayOptions: { show: { operation: ["task_create"] } },
    },
    {
      name: "add_assignees",
      displayName: "Add Assignees",
      type: "string",
      required: false,
      description: "Comma-separated user IDs to add.",
      displayOptions: { show: { operation: ["task_update"] } },
    },
    {
      name: "remove_assignees",
      displayName: "Remove Assignees",
      type: "string",
      required: false,
      description: "Comma-separated user IDs to remove.",
      displayOptions: { show: { operation: ["task_update"] } },
    },
    {
      name: "tags",
      displayName: "Tags",
      type: "string",
      required: false,
      description: "Comma-separated tag names. The tags must already exist in the space.",
      displayOptions: { show: { operation: ["task_create"] } },
    },
    {
      name: "due_date",
      displayName: "Due Date",
      type: "string",
      required: false,
      description: "ISO 8601 datetime or Unix milliseconds.",
      displayOptions: { show: { operation: ["task_create", "task_update", "list_create", "list_update", "goal_create", "goal_update"] } },
    },
    {
      name: "start_date",
      displayName: "Start Date",
      type: "string",
      required: false,
      description: "ISO 8601 datetime or Unix milliseconds.",
      displayOptions: { show: { operation: ["task_create", "task_update"] } },
    },
    {
      name: "time_estimate",
      displayName: "Time Estimate (minutes)",
      type: "number",
      required: false,
      displayOptions: { show: { operation: ["task_create", "task_update"] } },
    },
    {
      name: "parent_task_id",
      displayName: "Parent Task ID",
      type: "string",
      required: false,
      description: "Set to create the task as a subtask.",
      displayOptions: { show: { operation: ["task_create", "task_update"] } },
    },
    {
      name: "notify_all",
      displayName: "Notify All",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["task_create", "task_update", "comment_create"] } },
    },
    {
      name: "custom_fields",
      displayName: "Custom Fields",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Array of { "id": "<field_id>", "value": <value> }.',
      displayOptions: { show: { operation: ["task_create"] } },
    },

    // ── Task: get many filters ───────────────────────────
    {
      name: "include_subtasks",
      displayName: "Include Subtasks",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["task_get", "task_get_many"] } },
    },
    {
      name: "include_closed",
      displayName: "Include Closed",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["task_get_many"] } },
    },
    {
      name: "archived",
      displayName: "Archived",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["task_get_many", "list_get_many", "folder_get_many"] } },
    },
    {
      name: "statuses",
      displayName: "Statuses",
      type: "string",
      required: false,
      description: "Comma-separated status names to filter by.",
      displayOptions: { show: { operation: ["task_get_many"] } },
    },
    {
      name: "assignee_ids",
      displayName: "Assignee IDs",
      type: "string",
      required: false,
      description: "Comma-separated ClickUp user IDs to filter by.",
      displayOptions: { show: { operation: ["task_get_many"] } },
    },
    {
      name: "order_by",
      displayName: "Order By",
      type: "options",
      options: [
        { name: "Created", value: "created" },
        { name: "Updated", value: "updated" },
        { name: "Due Date", value: "due_date" },
        { name: "ID", value: "id" },
      ],
      required: false,
      displayOptions: { show: { operation: ["task_get_many"] } },
    },

    // ── Task: custom field ───────────────────────────────
    {
      name: "field_id",
      displayName: "Custom Field ID",
      type: "string",
      required: true,
      description: "Get available IDs with resource=List, operation=Get Custom Fields.",
      displayOptions: { show: { operation: ["task_set_custom_field"] } },
    },
    {
      name: "field_value",
      displayName: "Value",
      type: "string",
      required: true,
      skipValidation: true,
      description: "Value for the custom field. Valid JSON is parsed (numbers, arrays, objects); anything else is sent as text.",
      displayOptions: { show: { operation: ["task_set_custom_field"] } },
    },

    // ── List: where to create ────────────────────────────
    {
      name: "list_parent",
      displayName: "Create In",
      type: "options",
      options: [
        { name: "Folder", value: "folder" },
        { name: "Space (folderless)", value: "space" },
      ],
      default: "folder",
      required: true,
      displayOptions: { show: { operation: ["list_create", "list_get_many"] } },
    },
    // Requiredness here depends on TWO fields (operation + list_parent), which the
    // derived catalog schema can't express — it only keys off the first selector.
    // Left optional and enforced in validate() instead, so the MCP validator
    // doesn't demand both IDs at once.
    {
      name: "folder_id",
      displayName: "Folder ID",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["list_create", "list_get_many"], list_parent: ["folder"] } },
    },
    {
      name: "space_id",
      displayName: "Space ID",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["list_create", "list_get_many"], list_parent: ["space"] } },
    },
    {
      name: "unset_status",
      displayName: "Unset Status",
      type: "boolean",
      default: false,
      description: "Remove the list's status override so it inherits from the space.",
      displayOptions: { show: { operation: ["list_update"] } },
    },

    // ── Comment ──────────────────────────────────────────
    {
      name: "comment_on",
      displayName: "Comment On",
      type: "options",
      options: [
        { name: "Task", value: "task" },
        { name: "List", value: "list" },
        { name: "View", value: "view" },
      ],
      default: "task",
      required: true,
      displayOptions: { show: { operation: ["comment_create", "comment_get_many"] } },
    },
    {
      name: "comment_target_id",
      displayName: "Target ID",
      type: "string",
      required: true,
      description: "ID of the task, list or view the comment belongs to.",
      displayOptions: { show: { operation: ["comment_create", "comment_get_many"] } },
    },
    {
      name: "comment_text",
      displayName: "Comment Text",
      type: "string",
      required: true,
      typeOptions: { rows: 3 },
      displayOptions: { show: { operation: ["comment_create"] } },
    },
    {
      name: "comment_text",
      displayName: "Comment Text",
      type: "string",
      required: false,
      typeOptions: { rows: 3 },
      displayOptions: { show: { operation: ["comment_update"] } },
    },
    {
      name: "assignee",
      displayName: "Assignee ID",
      type: "string",
      required: false,
      description: "ClickUp user ID to assign.",
      displayOptions: { show: { operation: ["comment_create", "comment_update", "checklist_item_create", "checklist_item_update", "list_create", "list_update"] } },
    },
    {
      name: "resolved",
      displayName: "Resolved",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["comment_update", "checklist_item_update"] } },
    },

    // ── Checklist ────────────────────────────────────────
    {
      name: "position",
      displayName: "Position",
      type: "number",
      required: false,
      displayOptions: { show: { operation: ["checklist_update"] } },
    },
    {
      name: "parent_item_id",
      displayName: "Parent Item ID",
      type: "string",
      required: false,
      description: "Nest this item under another checklist item.",
      displayOptions: { show: { operation: ["checklist_item_update"] } },
    },

    // ── Time entry ───────────────────────────────────────
    {
      name: "start",
      displayName: "Start",
      type: "string",
      required: true,
      description: "ISO 8601 datetime or Unix milliseconds.",
      displayOptions: { show: { operation: ["time_entry_create"] } },
    },
    {
      name: "duration",
      displayName: "Duration (minutes)",
      type: "number",
      required: true,
      displayOptions: { show: { operation: ["time_entry_create"] } },
    },
    {
      name: "start",
      displayName: "Start",
      type: "string",
      required: false,
      description: "ISO 8601 datetime or Unix milliseconds.",
      displayOptions: { show: { operation: ["time_entry_update"] } },
    },
    {
      name: "duration",
      displayName: "Duration (minutes)",
      type: "number",
      required: false,
      displayOptions: { show: { operation: ["time_entry_update"] } },
    },
    {
      name: "billable",
      displayName: "Billable",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["time_entry_create", "time_entry_start", "time_entry_update"] } },
    },
    {
      name: "time_entry_description",
      displayName: "Description",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["time_entry_create", "time_entry_start", "time_entry_update"] } },
    },
    {
      name: "start_date",
      displayName: "From",
      type: "string",
      required: false,
      description: "ISO 8601 datetime or Unix milliseconds. Filters entries started after this.",
      displayOptions: { show: { operation: ["time_entry_get_many"] } },
    },
    {
      name: "end_date",
      displayName: "To",
      type: "string",
      required: false,
      description: "ISO 8601 datetime or Unix milliseconds.",
      displayOptions: { show: { operation: ["time_entry_get_many"] } },
    },

    // ── Goal ─────────────────────────────────────────────
    {
      name: "color",
      displayName: "Color",
      type: "string",
      required: false,
      placeholder: "#32a852",
      typeOptions: { widget: "color_picker" },
      displayOptions: { show: { operation: ["goal_create", "goal_update"] } },
    },
    {
      name: "owners",
      displayName: "Owners",
      type: "string",
      required: false,
      description: "Comma-separated ClickUp user IDs.",
      displayOptions: { show: { operation: ["goal_create"] } },
    },
    {
      name: "add_owners",
      displayName: "Add Owners",
      type: "string",
      required: false,
      description: "Comma-separated ClickUp user IDs.",
      displayOptions: { show: { operation: ["goal_update"] } },
    },
    {
      name: "remove_owners",
      displayName: "Remove Owners",
      type: "string",
      required: false,
      description: "Comma-separated ClickUp user IDs.",
      displayOptions: { show: { operation: ["goal_update"] } },
    },

    // ── Tag ──────────────────────────────────────────────
    {
      name: "tag_name",
      displayName: "Tag Name",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: ["tag_create", "tag_update", "tag_delete", "tag_add_to_task", "tag_remove_from_task"],
        },
      },
    },
    {
      name: "new_tag_name",
      displayName: "New Tag Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["tag_update"] } },
    },
    {
      name: "tag_foreground",
      displayName: "Foreground Color",
      type: "string",
      required: false,
      placeholder: "#ffffff",
      typeOptions: { widget: "color_picker" },
      displayOptions: { show: { operation: ["tag_create", "tag_update"] } },
    },
    {
      name: "tag_background",
      displayName: "Background Color",
      type: "string",
      required: false,
      placeholder: "#7B68EE",
      typeOptions: { widget: "color_picker" },
      displayOptions: { show: { operation: ["tag_create", "tag_update"] } },
    },

    // ── Shared ───────────────────────────────────────────
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      description: "Maximum number of items to return.",
      displayOptions: {
        show: {
          operation: [
            "task_get_many",
            "task_get_members",
            "list_get_many",
            "folder_get_many",
            "comment_get_many",
            "goal_get_many",
            "time_entry_get_many",
            "tag_get_many",
          ],
        },
      },
    },
    {
      name: "additional_fields",
      displayName: "Additional Fields",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Raw JSON merged into the request body. Escape hatch for ClickUp fields not exposed above.",
      displayOptions: {
        show: {
          operation: [
            "task_create",
            "task_update",
            "list_create",
            "list_update",
            "goal_create",
            "goal_update",
            "time_entry_create",
            "time_entry_start",
            "time_entry_update",
          ],
        },
      },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, limit } = ctx.input;
    const token = ctx.credentials.accessToken || ctx.credentials.token || ctx.credentials.apiKey || "";
    const i = ctx.input;

    // Task body shared by create/update. `content` and `markdown_content` are
    // mutually exclusive in ClickUp, so only one is ever sent.
    const taskBody = (): Record<string, any> => {
      const body: Record<string, any> = compact({
        name: i.name,
        status: i.status,
        priority: i.priority ? parseInt(String(i.priority), 10) : undefined,
        due_date: toUnixMs(i.due_date),
        due_date_time: i.due_date ? true : undefined,
        start_date: toUnixMs(i.start_date),
        start_date_time: i.start_date ? true : undefined,
        time_estimate: typeof i.time_estimate === "number" ? i.time_estimate * 60_000 : undefined,
        parent: i.parent_task_id,
        notify_all: i.notify_all === true ? true : undefined,
      });
      if (i.description) {
        if (i.markdown) body.markdown_content = i.description;
        else body.content = i.description;
      }
      return body;
    };

    switch (operation) {
      // ── Workspace ────────────────────────────────────────
      case "workspace_get_many": {
        const res = await clickupApi(token, "GET", "/team");
        return listResult("teams", res.teams);
      }

      case "workspace_get_spaces": {
        const res = await clickupApi(token, "GET", `/team/${i.team_id}/space`);
        return listResult("spaces", res.spaces);
      }

      case "workspace_get_space":
        return clickupApi(token, "GET", `/space/${i.space_id}`);

      // ── Task ─────────────────────────────────────────────
      case "task_create": {
        const body = withExtras(
          {
            ...taskBody(),
            ...compact({
              assignees: toIdArray(i.assignees),
              tags: toStringArray(i.tags),
              custom_fields: parseJson(i.custom_fields, "custom_fields"),
            }),
          },
          i.additional_fields,
        );
        return clickupApi(token, "POST", `/list/${i.list_id}/task`, body);
      }

      case "task_get": {
        const query = compact({ include_subtasks: i.include_subtasks === true ? true : undefined });
        return clickupApi(token, "GET", `/task/${i.task_id}`, undefined, query);
      }

      case "task_get_many": {
        const query = compact({
          archived: i.archived === true ? true : undefined,
          subtasks: i.include_subtasks === true ? true : undefined,
          include_closed: i.include_closed === true ? true : undefined,
          order_by: i.order_by,
          statuses: toStringArray(i.statuses),
          assignees: toIdArray(i.assignee_ids),
        });
        const res = await clickupApi(token, "GET", `/list/${i.list_id}/task`, undefined, query);
        return listResult("tasks", res.tasks, limit);
      }

      case "task_update": {
        const add = toIdArray(i.add_assignees);
        const rem = toIdArray(i.remove_assignees);
        const body = withExtras(taskBody(), i.additional_fields);
        if (add || rem) body.assignees = { add: add ?? [], rem: rem ?? [] };
        return clickupApi(token, "PUT", `/task/${i.task_id}`, body);
      }

      case "task_delete":
        await clickupApi(token, "DELETE", `/task/${i.task_id}`);
        return { ok: true, id: i.task_id };

      case "task_set_custom_field": {
        // ClickUp rejects a bare scalar; the value always goes inside { value }.
        const value = typeof i.field_value === "string"
          ? (() => {
              try { return JSON.parse(i.field_value); } catch { return i.field_value; }
            })()
          : i.field_value;
        return clickupApi(token, "POST", `/task/${i.task_id}/field/${i.field_id}`, { value });
      }

      case "task_get_members": {
        const res = await clickupApi(token, "GET", `/task/${i.task_id}/member`);
        return listResult("members", res.members, limit);
      }

      // ── List ─────────────────────────────────────────────
      case "list_create": {
        const body = withExtras(
          compact({
            name: i.name,
            content: i.description,
            status: i.status,
            priority: i.priority ? parseInt(String(i.priority), 10) : undefined,
            assignee: i.assignee ? parseInt(String(i.assignee), 10) : undefined,
            due_date: toUnixMs(i.due_date),
            due_date_time: i.due_date ? true : undefined,
          }),
          i.additional_fields,
        );
        const path = i.list_parent === "space"
          ? `/space/${i.space_id}/list`
          : `/folder/${i.folder_id}/list`;
        return clickupApi(token, "POST", path, body);
      }

      case "list_get":
        return clickupApi(token, "GET", `/list/${i.list_id}`);

      case "list_get_many": {
        const path = i.list_parent === "space"
          ? `/space/${i.space_id}/list`
          : `/folder/${i.folder_id}/list`;
        const query = compact({ archived: i.archived === true ? true : undefined });
        const res = await clickupApi(token, "GET", path, undefined, query);
        return listResult("lists", res.lists, limit);
      }

      case "list_update": {
        const body = withExtras(
          compact({
            name: i.name,
            content: i.description,
            priority: i.priority ? parseInt(String(i.priority), 10) : undefined,
            assignee: i.assignee ? parseInt(String(i.assignee), 10) : undefined,
            due_date: toUnixMs(i.due_date),
            due_date_time: i.due_date ? true : undefined,
            unset_status: i.unset_status === true ? true : undefined,
          }),
          i.additional_fields,
        );
        return clickupApi(token, "PUT", `/list/${i.list_id}`, body);
      }

      case "list_delete":
        await clickupApi(token, "DELETE", `/list/${i.list_id}`);
        return { ok: true, id: i.list_id };

      case "list_get_fields": {
        const res = await clickupApi(token, "GET", `/list/${i.list_id}/field`);
        return listResult("fields", res.fields);
      }

      // ── Folder ───────────────────────────────────────────
      case "folder_create":
        return clickupApi(token, "POST", `/space/${i.space_id}/folder`, { name: i.name });

      case "folder_get":
        return clickupApi(token, "GET", `/folder/${i.folder_id}`);

      case "folder_get_many": {
        const query = compact({ archived: i.archived === true ? true : undefined });
        const res = await clickupApi(token, "GET", `/space/${i.space_id}/folder`, undefined, query);
        return listResult("folders", res.folders, limit);
      }

      case "folder_update":
        return clickupApi(token, "PUT", `/folder/${i.folder_id}`, compact({ name: i.name }));

      case "folder_delete":
        await clickupApi(token, "DELETE", `/folder/${i.folder_id}`);
        return { ok: true, id: i.folder_id };

      // ── Comment ──────────────────────────────────────────
      case "comment_create": {
        const body = compact({
          comment_text: i.comment_text,
          assignee: i.assignee ? parseInt(String(i.assignee), 10) : undefined,
          notify_all: i.notify_all === true ? true : undefined,
        });
        return clickupApi(token, "POST", `/${i.comment_on}/${i.comment_target_id}/comment`, body);
      }

      case "comment_get_many": {
        const res = await clickupApi(token, "GET", `/${i.comment_on}/${i.comment_target_id}/comment`);
        return listResult("comments", res.comments, limit);
      }

      case "comment_update": {
        const body = compact({
          comment_text: i.comment_text,
          assignee: i.assignee ? parseInt(String(i.assignee), 10) : undefined,
          resolved: i.resolved === true ? true : undefined,
        });
        await clickupApi(token, "PUT", `/comment/${i.comment_id}`, body);
        return { ok: true, id: i.comment_id };
      }

      case "comment_delete":
        await clickupApi(token, "DELETE", `/comment/${i.comment_id}`);
        return { ok: true, id: i.comment_id };

      // ── Checklist ────────────────────────────────────────
      case "checklist_create": {
        const res = await clickupApi(token, "POST", `/task/${i.task_id}/checklist`, { name: i.name });
        return res.checklist ?? res;
      }

      case "checklist_update": {
        const body = compact({
          name: i.name,
          position: typeof i.position === "number" ? i.position : undefined,
        });
        const res = await clickupApi(token, "PUT", `/checklist/${i.checklist_id}`, body);
        return res.checklist ?? res;
      }

      case "checklist_delete":
        await clickupApi(token, "DELETE", `/checklist/${i.checklist_id}`);
        return { ok: true, id: i.checklist_id };

      case "checklist_item_create": {
        const body = compact({
          name: i.name,
          assignee: i.assignee ? parseInt(String(i.assignee), 10) : undefined,
        });
        const res = await clickupApi(token, "POST", `/checklist/${i.checklist_id}/checklist_item`, body);
        return res.checklist ?? res;
      }

      case "checklist_item_update": {
        const body = compact({
          name: i.name,
          parent: i.parent_item_id,
          assignee: i.assignee ? parseInt(String(i.assignee), 10) : undefined,
          resolved: i.resolved === true ? true : undefined,
        });
        const res = await clickupApi(
          token,
          "PUT",
          `/checklist/${i.checklist_id}/checklist_item/${i.checklist_item_id}`,
          body,
        );
        return res.checklist ?? res;
      }

      case "checklist_item_delete":
        await clickupApi(token, "DELETE", `/checklist/${i.checklist_id}/checklist_item/${i.checklist_item_id}`);
        return { ok: true, id: i.checklist_item_id };

      // ── Time entry ───────────────────────────────────────
      case "time_entry_create": {
        const body = withExtras(
          compact({
            tid: i.task_id,
            start: toUnixMs(i.start),
            duration: typeof i.duration === "number" ? i.duration * 60_000 : undefined,
            billable: i.billable === true ? true : undefined,
            description: i.time_entry_description,
          }),
          i.additional_fields,
        );
        const res = await clickupApi(token, "POST", `/team/${i.team_id}/time_entries`, body);
        return res.data ?? res;
      }

      case "time_entry_get": {
        const res = await clickupApi(token, "GET", `/team/${i.team_id}/time_entries/${i.time_entry_id}`);
        return res.data ?? res;
      }

      case "time_entry_get_many": {
        const query = compact({
          start_date: toUnixMs(i.start_date),
          end_date: toUnixMs(i.end_date),
        });
        const res = await clickupApi(token, "GET", `/team/${i.team_id}/time_entries`, undefined, query);
        return listResult("time_entries", res.data, limit);
      }

      case "time_entry_get_running": {
        const res = await clickupApi(token, "GET", `/team/${i.team_id}/time_entries/current`);
        // ClickUp returns { data: null } when no timer is running.
        return res.data ?? { running: false };
      }

      case "time_entry_start": {
        const body = withExtras(
          compact({
            tid: i.task_id,
            billable: i.billable === true ? true : undefined,
            description: i.time_entry_description,
          }),
          i.additional_fields,
        );
        const res = await clickupApi(token, "POST", `/team/${i.team_id}/time_entries/start`, body);
        return res.data ?? res;
      }

      case "time_entry_stop": {
        const res = await clickupApi(token, "POST", `/team/${i.team_id}/time_entries/stop`);
        if (!res.data) throw new Error("No running timer to stop.");
        return res.data;
      }

      case "time_entry_update": {
        const body = withExtras(
          compact({
            start: toUnixMs(i.start),
            duration: typeof i.duration === "number" ? i.duration * 60_000 : undefined,
            billable: i.billable === true ? true : undefined,
            description: i.time_entry_description,
          }),
          i.additional_fields,
        );
        const res = await clickupApi(
          token,
          "PUT",
          `/team/${i.team_id}/time_entries/${i.time_entry_id}`,
          body,
        );
        return res.data ?? res;
      }

      case "time_entry_delete":
        await clickupApi(token, "DELETE", `/team/${i.team_id}/time_entries/${i.time_entry_id}`);
        return { ok: true, id: i.time_entry_id };

      // ── Goal ─────────────────────────────────────────────
      case "goal_create": {
        const body = withExtras(
          compact({
            name: i.name,
            description: i.description,
            due_date: toUnixMs(i.due_date),
            color: i.color,
            owners: toIdArray(i.owners),
            multiple_owners: toIdArray(i.owners) ? true : undefined,
          }),
          i.additional_fields,
        );
        const res = await clickupApi(token, "POST", `/team/${i.team_id}/goal`, body);
        return res.goal ?? res;
      }

      case "goal_get": {
        const res = await clickupApi(token, "GET", `/goal/${i.goal_id}`);
        return res.goal ?? res;
      }

      case "goal_get_many": {
        const res = await clickupApi(token, "GET", `/team/${i.team_id}/goal`);
        return listResult("goals", res.goals, limit);
      }

      case "goal_update": {
        const body = withExtras(
          compact({
            name: i.name,
            description: i.description,
            due_date: toUnixMs(i.due_date),
            color: i.color,
            add_owners: toIdArray(i.add_owners),
            rem_owners: toIdArray(i.remove_owners),
          }),
          i.additional_fields,
        );
        const res = await clickupApi(token, "PUT", `/goal/${i.goal_id}`, body);
        return res.goal ?? res;
      }

      case "goal_delete":
        await clickupApi(token, "DELETE", `/goal/${i.goal_id}`);
        return { ok: true, id: i.goal_id };

      // ── Tag ──────────────────────────────────────────────
      case "tag_get_many": {
        const res = await clickupApi(token, "GET", `/space/${i.space_id}/tag`);
        return listResult("tags", res.tags, limit);
      }

      case "tag_create":
        await clickupApi(token, "POST", `/space/${i.space_id}/tag`, {
          tag: compact({ name: i.tag_name, tag_fg: i.tag_foreground, tag_bg: i.tag_background }),
        });
        return { ok: true, name: i.tag_name };

      case "tag_update":
        await clickupApi(token, "PUT", `/space/${i.space_id}/tag/${encodeURIComponent(i.tag_name)}`, {
          tag: compact({ name: i.new_tag_name, tag_fg: i.tag_foreground, tag_bg: i.tag_background }),
        });
        return { ok: true, name: i.new_tag_name };

      case "tag_delete":
        await clickupApi(token, "DELETE", `/space/${i.space_id}/tag/${encodeURIComponent(i.tag_name)}`);
        return { ok: true, name: i.tag_name };

      case "tag_add_to_task":
        await clickupApi(token, "POST", `/task/${i.task_id}/tag/${encodeURIComponent(i.tag_name)}`);
        return { ok: true, id: i.task_id, name: i.tag_name };

      case "tag_remove_from_task":
        await clickupApi(token, "DELETE", `/task/${i.task_id}/tag/${encodeURIComponent(i.tag_name)}`);
        return { ok: true, id: i.task_id, name: i.tag_name };

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "task_update") {
      const touches = [
        "name", "description", "status", "priority", "due_date", "start_date",
        "time_estimate", "parent_task_id", "add_assignees", "remove_assignees",
        "additional_fields",
      ];
      if (!touches.some((k) => params[k] !== undefined && params[k] !== "")) {
        issues.push({
          error: "parameter_missing",
          detail: "task_update needs at least one field to change (name, description, status, priority, dates, assignees…).",
        });
      }
    }

    if (params.operation === "list_create" || params.operation === "list_get_many") {
      const parent = params.list_parent ?? "folder";
      const needed = parent === "space" ? "space_id" : "folder_id";
      if (!params[needed]) {
        issues.push({
          error: "parameter_missing",
          detail: `'${needed}' is required when list_parent is '${parent}'.`,
        });
      }
    }

    if (params.operation === "tag_update" && params.tag_name && params.new_tag_name === params.tag_name) {
      issues.push({
        error: "invalid_parameter",
        detail: "'new_tag_name' must differ from 'tag_name'.",
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Invalid ClickUp token. Check your credentials.";
    if (msg.includes("403")) return "Your ClickUp token lacks permissions for this resource.";
    if (msg.includes("404")) return "ClickUp resource not found. Check the ID (workspace, space, list or task).";
    if (msg.includes("429")) return "ClickUp rate limit reached (100 req/min). Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    has_list_id: Boolean(input.list_id),
    has_task_id: Boolean(input.task_id),
  }),
});
