import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { validatePath } from "../paths";
import { atomicMergePaths, recordEvent } from "../utils";

export async function opMerge(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {}, {
    requireWritable: true,
  });

  const values = ctx.input.values ?? ctx.input.fields;
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("values must be an object mapping paths to values");
  }

  const pathsWritten: string[] = [];
  const normalized: Record<string, unknown> = {};

  for (const [path, value] of Object.entries(values as Record<string, unknown>)) {
    validatePath(path);
    normalized[path] = value;
    pathsWritten.push(path);
  }

  const result = await atomicMergePaths(sql, {
    workspaceId,
    paths: normalized,
    expectedVersion: ctx.input.expected_version,
  });

  await recordEvent(sql, {
    workspaceId,
    version: result.version,
    operation: "merge",
    patch: values,
    valuePreview: `${pathsWritten.length} path(s)`,
  });

  return {
    ok: true,
    workspace_id: workspaceId,
    version: result.version,
    paths: pathsWritten,
  };
}
