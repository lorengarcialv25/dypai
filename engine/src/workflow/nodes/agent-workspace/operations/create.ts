import type { NodeExecutionContext } from "../../types";
import { ensureTables } from "../tables";
import { WORKSPACES_TABLE } from "../constants";
import { assertStateSize, recordEvent } from "../utils";

export async function opCreate(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const {
    workspace_type,
    scope_key,
    initial_state = {},
    metadata = {},
    workflow_run_id,
  } = ctx.input;

  if (!workspace_type || typeof workspace_type !== "string") {
    throw new Error("workspace_type is required");
  }

  const currentUser = ctx.context.currentUser || {};
  const ownerUserId = currentUser.id ?? currentUser.sub ?? null;
  const state = initial_state && typeof initial_state === "object" ? initial_state : {};
  assertStateSize(state);

  const rows = await sql.unsafe(
    `INSERT INTO ${WORKSPACES_TABLE}
       (workspace_type, scope_key, owner_user_id, workflow_run_id, state, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
     RETURNING id, version, state`,
    [
      workspace_type,
      scope_key ?? null,
      ownerUserId,
      workflow_run_id ?? currentUser.execution_id ?? null,
      state,
      metadata && typeof metadata === "object" ? metadata : {},
    ],
  );

  const row = rows[0] as any;
  let parsedState = row.state ?? {};
  if (typeof parsedState === "string") {
    try {
      parsedState = JSON.parse(parsedState);
    } catch {
      parsedState = {};
    }
  }

  await recordEvent(sql, {
    workspaceId: row.id,
    version: Number(row.version),
    operation: "create",
    metadata: { workspace_type, scope_key: scope_key ?? null },
  });

  return {
    ok: true,
    workspace_id: row.id,
    version: Number(row.version),
    state: parsedState,
  };
}
