import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { validatePath } from "../paths";
import { atomicPatchText, recordEvent } from "../utils";

export async function opPatchText(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {}, {
    requireWritable: true,
  });

  const path = validatePath(ctx.input.path).join(".");
  const find = ctx.input.find;
  const replace = ctx.input.replace;

  if (typeof find !== "string") {
    throw new Error("find must be a string");
  }
  if (replace === undefined) {
    throw new Error("replace is required");
  }

  const result = await atomicPatchText(sql, {
    workspaceId,
    path,
    find,
    replace: String(replace),
    expectedVersion: ctx.input.expected_version,
  });

  await recordEvent(sql, {
    workspaceId,
    version: result.version,
    operation: "patch_text",
    path,
    valuePreview: `replaced ${find.length} chars`,
  });

  return {
    ok: true,
    workspace_id: workspaceId,
    version: result.version,
  };
}
