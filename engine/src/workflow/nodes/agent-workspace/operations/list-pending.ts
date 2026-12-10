import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { getAtPath } from "../paths";

export async function opListPending(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  const row = await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {});

  const pending = getAtPath(row.state, "pending");
  const pendingMap = pending && typeof pending === "object" && !Array.isArray(pending)
    ? pending as Record<string, unknown>
    : {};

  return {
    ok: true,
    workspace_id: workspaceId,
    version: row.version,
    pending: pendingMap,
    count: Object.keys(pendingMap).length,
  };
}
