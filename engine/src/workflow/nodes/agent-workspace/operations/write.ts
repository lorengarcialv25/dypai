import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { validatePath } from "../paths";
import { atomicJsonbSet, recordEvent, valuePreview } from "../utils";

export async function opWrite(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {}, {
    requireWritable: true,
  });

  const path = validatePath(ctx.input.path).join(".");
  const { value, expected_version } = ctx.input;

  const result = await atomicJsonbSet(sql, {
    workspaceId,
    path,
    value,
    expectedVersion: expected_version,
  });

  await recordEvent(sql, {
    workspaceId,
    version: result.version,
    operation: "write",
    path,
    valuePreview: valuePreview(value),
  });

  return {
    ok: true,
    workspace_id: workspaceId,
    version: result.version,
  };
}
