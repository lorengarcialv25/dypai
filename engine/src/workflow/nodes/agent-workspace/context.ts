import type { Sql } from "postgres";
import type { NodeExecutionContext } from "../types";
import { WORKSPACES_TABLE } from "./constants";

export interface WorkspaceRow {
  id: string;
  status: string;
  version: number;
  owner_user_id: string | null;
  state: Record<string, any>;
}

export function isAgentToolContext(currentUser: Record<string, any>): boolean {
  return currentUser.trigger_source === "agent_tool";
}

/**
 * Resolve workspace_id for an operation.
 * Agent tools MUST use server-bound id; explicit workspace_id from LLM args is ignored.
 */
export function resolveWorkspaceId(
  ctx: NodeExecutionContext,
  input: Record<string, any>,
): string {
  const currentUser = ctx.context.currentUser || {};
  const boundId = currentUser.agent_workspace_id;

  if (isAgentToolContext(currentUser)) {
    if (!boundId) {
      throw new Error(
        "No active workspace bound to this agent execution. Configure active_workspace_id on the agent step.",
      );
    }
    return String(boundId);
  }

  if (input.workspace_id) {
    return String(input.workspace_id);
  }

  if (boundId) {
    return String(boundId);
  }

  throw new Error("workspace_id is required");
}

export async function loadWorkspaceRow(
  sql: Sql,
  workspaceId: string,
): Promise<WorkspaceRow | null> {
  const rows = await sql.unsafe(
    `SELECT id, status, version, owner_user_id, state
     FROM ${WORKSPACES_TABLE}
     WHERE id = $1`,
    [workspaceId],
  );

  if (!rows.length) return null;

  const row = rows[0] as any;
  let state = row.state ?? {};
  if (typeof state === "string") {
    try {
      state = JSON.parse(state);
    } catch {
      state = {};
    }
  }

  return {
    id: row.id,
    status: row.status,
    version: Number(row.version),
    owner_user_id: row.owner_user_id ?? null,
    state,
  };
}

export async function assertWorkspaceAccess(
  sql: Sql,
  workspaceId: string,
  currentUser: Record<string, any>,
  options: { requireWritable?: boolean } = {},
): Promise<WorkspaceRow> {
  const row = await loadWorkspaceRow(sql, workspaceId);
  if (!row) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }

  const userId = currentUser.id ?? currentUser.sub ?? null;
  const boundId = currentUser.agent_workspace_id ?? null;
  const boundOwner = currentUser.agent_workspace_owner_user_id ?? null;

  if (row.owner_user_id == null) {
    if (!isAgentToolContext(currentUser)) {
      throw new Error(
        "Access denied: ownerless workspaces are only accessible via agent tool binding",
      );
    }
    if (!boundId || String(boundId) !== workspaceId) {
      throw new Error(
        "Access denied: ownerless workspace requires matching agent_workspace_id binding",
      );
    }
  } else {
    if (userId && row.owner_user_id !== userId) {
      throw new Error("Access denied: workspace belongs to another user");
    }

    if (boundOwner && userId && boundOwner !== userId) {
      throw new Error("Access denied: workspace binding owner mismatch");
    }
  }

  if (options.requireWritable && row.status !== "active") {
    throw new Error(`Workspace is ${row.status}; writes are not allowed`);
  }

  return row;
}

/** Called by agent node before tool execution to validate active workspace binding. */
export async function validateWorkspaceForAgentBinding(
  sql: Sql,
  workspaceId: string,
  userId?: string | null,
): Promise<{ owner_user_id: string | null }> {
  const row = await loadWorkspaceRow(sql, workspaceId);
  if (!row) {
    throw new Error(`active_workspace_id references unknown workspace: ${workspaceId}`);
  }

  if (row.status === "deleted") {
    throw new Error(`active_workspace_id references deleted workspace: ${workspaceId}`);
  }

  if (row.owner_user_id && userId && row.owner_user_id !== userId) {
    throw new Error("active_workspace_id does not belong to the current user");
  }

  return { owner_user_id: row.owner_user_id };
}
