import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { getAtPath } from "../paths";

export async function opProject(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  const row = await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {});

  const projectionInput = ctx.input.projection;
  if (!projectionInput || typeof projectionInput !== "object" || Array.isArray(projectionInput)) {
    throw new Error("projection must be an object mapping output keys to state paths");
  }

  const projection: Record<string, unknown> = {};

  for (const [outKey, statePath] of Object.entries(projectionInput as Record<string, unknown>)) {
    if (typeof statePath !== "string") {
      throw new Error(`projection.${outKey} must be a string path`);
    }
    projection[outKey] = getAtPath(row.state, statePath);
  }

  return {
    ok: true,
    workspace_id: workspaceId,
    version: row.version,
    projection,
  };
}
