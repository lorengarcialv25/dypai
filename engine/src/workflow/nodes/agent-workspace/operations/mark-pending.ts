import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { validatePath } from "../paths";
import { atomicMarkPending, recordEvent } from "../utils";

export async function opMarkPending(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {}, {
    requireWritable: true,
  });

  const path = validatePath(ctx.input.path).join(".");
  const reason = String(ctx.input.reason ?? "pending");

  const result = await atomicMarkPending(sql, {
    workspaceId,
    fieldPath: path,
    reason,
    expectedVersion: ctx.input.expected_version,
  });

  await recordEvent(sql, {
    workspaceId,
    version: result.version,
    operation: "mark_pending",
    path: `pending.${path}`,
    valuePreview: reason.slice(0, 200),
  });

  return {
    ok: true,
    workspace_id: workspaceId,
    version: result.version,
  };
}
