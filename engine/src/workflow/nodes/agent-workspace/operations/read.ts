import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { getAtPath } from "../paths";

export async function opRead(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  const row = await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {});

  const paths = Array.isArray(ctx.input.paths) ? ctx.input.paths : null;

  if (!paths || paths.length === 0) {
    return {
      ok: true,
      workspace_id: workspaceId,
      version: row.version,
      status: row.status,
      state: row.state,
    };
  }

  const projected: Record<string, unknown> = {};
  for (const path of paths) {
    if (typeof path !== "string") continue;
    projected[path] = getAtPath(row.state, path);
  }

  return {
    ok: true,
    workspace_id: workspaceId,
    version: row.version,
    status: row.status,
    state: projected,
  };
}
