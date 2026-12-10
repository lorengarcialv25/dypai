import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { bumpStatus, recordEvent } from "../utils";

export async function opFinalize(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  const row = await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {});

  if (row.status === "finalized") {
    return {
      ok: true,
      workspace_id: workspaceId,
      version: row.version,
      status: row.status,
    };
  }

  const result = await bumpStatus(sql, {
    workspaceId,
    status: "finalized",
    setFinalizedAt: true,
  });

  await recordEvent(sql, {
    workspaceId,
    version: result.version,
    operation: "finalize",
  });

  return {
    ok: true,
    workspace_id: workspaceId,
    version: result.version,
    status: "finalized",
  };
}

export async function opReopen(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  const row = await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {});

  if (row.status === "active") {
    return {
      ok: true,
      workspace_id: workspaceId,
      version: row.version,
      status: row.status,
    };
  }

  const result = await bumpStatus(sql, {
    workspaceId,
    status: "active",
    clearFinalizedAt: true,
  });

  await recordEvent(sql, {
    workspaceId,
    version: result.version,
    operation: "reopen",
  });

  return {
    ok: true,
    workspace_id: workspaceId,
    version: result.version,
    status: "active",
  };
}
