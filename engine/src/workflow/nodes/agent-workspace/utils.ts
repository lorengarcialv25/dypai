import type { Sql } from "postgres";
import { EVENTS_TABLE, MAX_STATE_BYTES, MAX_VALUE_BYTES, WORKSPACES_TABLE } from "./constants";
import { pathToPgArray, pgArrayToSegments, pendingFieldPgArray, toPgTextArray } from "./paths";

/**
 * Build nested jsonb_set() SQL that creates missing object parents.
 * Plain jsonb_set(state, '{a,b}', val, true) is a no-op when `a` is absent.
 */
export function buildDeepJsonbSetExpr(
  stateExpr: string,
  segments: string[],
  valueParamRef: string,
): string {
  if (segments.length === 0) {
    throw new Error("jsonb path must have at least one segment");
  }

  let expr = stateExpr;
  for (let i = 0; i < segments.length - 1; i++) {
    const parentPath = toPgTextArray(segments.slice(0, i + 1));
    const parentValueExpr = `CASE WHEN jsonb_typeof(${expr} #> '${parentPath}'::text[]) = 'object' THEN ${expr} #> '${parentPath}'::text[] ELSE '{}'::jsonb END`;
    expr = `jsonb_set(${expr}, '${parentPath}'::text[], ${parentValueExpr}, true)`;
  }

  const fullPath = toPgTextArray(segments);
  return `jsonb_set(${expr}, '${fullPath}'::text[], ${valueParamRef}::jsonb, true)`;
}

export function buildDeepJsonbSetAppendExpr(
  stateExpr: string,
  segments: string[],
  valueParamRef: string,
): string {
  if (segments.length === 0) {
    throw new Error("jsonb path must have at least one segment");
  }

  let expr = stateExpr;
  for (let i = 0; i < segments.length - 1; i++) {
    const parentPath = toPgTextArray(segments.slice(0, i + 1));
    const parentValueExpr = `CASE WHEN jsonb_typeof(${expr} #> '${parentPath}'::text[]) = 'object' THEN ${expr} #> '${parentPath}'::text[] ELSE '{}'::jsonb END`;
    expr = `jsonb_set(${expr}, '${parentPath}'::text[], ${parentValueExpr}, true)`;
  }

  const fullPath = toPgTextArray(segments);
  const currentArrayExpr = `CASE WHEN jsonb_typeof(${expr} #> '${fullPath}'::text[]) = 'array' THEN ${expr} #> '${fullPath}'::text[] ELSE '[]'::jsonb END`;
  return `jsonb_set(${expr}, '${fullPath}'::text[], ${currentArrayExpr} || jsonb_build_array(${valueParamRef}::jsonb), true)`;
}

export function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function assertValueSize(value: unknown): void {
  const size = jsonByteLength(value);
  if (size > MAX_VALUE_BYTES) {
    throw new Error(`value exceeds maximum size of ${MAX_VALUE_BYTES} bytes`);
  }
}

export function assertStateSize(state: unknown): void {
  const size = jsonByteLength(state);
  if (size > MAX_STATE_BYTES) {
    throw new Error(`workspace state exceeds maximum size of ${MAX_STATE_BYTES} bytes`);
  }
}

export function valuePreview(value: unknown, maxLen = 200): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}

export async function recordEvent(
  sql: Sql,
  params: {
    workspaceId: string;
    version: number;
    operation: string;
    path?: string;
    patch?: unknown;
    valuePreview?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const queryParams: any[] = [
    params.workspaceId,
    params.version,
    params.operation,
    params.path ?? null,
    params.patch ?? null,
    params.valuePreview ?? null,
    params.metadata ?? {},
  ];

  await sql.unsafe(
    `INSERT INTO ${EVENTS_TABLE}
       (workspace_id, version, operation, path, patch, value_preview, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb)`,
    queryParams,
  );
}

export async function atomicJsonbSet(
  sql: Sql,
  params: {
    workspaceId: string;
    path: string;
    value: unknown;
    expectedVersion?: number | null;
    requireActive?: boolean;
  },
): Promise<{ version: number; state: Record<string, any> }> {
  return atomicJsonbSetPgPath(sql, {
    workspaceId: params.workspaceId,
    pgPath: pathToPgArray(params.path),
    value: params.value,
    expectedVersion: params.expectedVersion,
    requireActive: params.requireActive,
  });
}

export async function atomicJsonbSetPgPath(
  sql: Sql,
  params: {
    workspaceId: string;
    pgPath: string;
    value: unknown;
    expectedVersion?: number | null;
    requireActive?: boolean;
  },
): Promise<{ version: number; state: Record<string, any> }> {
  assertValueSize(params.value);

  const segments = pgArrayToSegments(params.pgPath);
  const stateExpr = buildDeepJsonbSetExpr("state", segments, "$2");

  const versionClause = params.expectedVersion != null && params.expectedVersion !== undefined
    ? `AND version = $3`
    : "";
  const statusClause = params.requireActive !== false ? `AND status = 'active'` : "";

  const queryParams: any[] = [params.workspaceId, params.value];
  if (params.expectedVersion != null && params.expectedVersion !== undefined) {
    queryParams.push(params.expectedVersion);
  }

  const rows = await sql.unsafe(
    `UPDATE ${WORKSPACES_TABLE}
     SET state = ${stateExpr},
         version = version + 1,
         updated_at = now()
     WHERE id = $1
       ${statusClause}
       ${versionClause}
     RETURNING version, state`,
    queryParams,
  );

  if (!rows.length) {
    if (params.expectedVersion != null && params.expectedVersion !== undefined) {
      throw new Error("version conflict: workspace was modified concurrently");
    }
    throw new Error("workspace not found or not writable");
  }

  const row = rows[0] as any;
  let state = row.state ?? {};
  if (typeof state === "string") {
    try {
      state = JSON.parse(state);
    } catch {
      state = {};
    }
  }

  assertStateSize(state);

  return { version: Number(row.version), state };
}

export async function atomicReplaceState(
  sql: Sql,
  params: {
    workspaceId: string;
    state: Record<string, any>;
    expectedVersion?: number | null;
    requireActive?: boolean;
  },
): Promise<{ version: number; state: Record<string, any> }> {
  assertStateSize(params.state);

  const versionClause = params.expectedVersion != null && params.expectedVersion !== undefined
    ? `AND version = $3`
    : "";
  const statusClause = params.requireActive !== false ? `AND status = 'active'` : "";

  const queryParams: any[] = [params.workspaceId, params.state];
  if (params.expectedVersion != null && params.expectedVersion !== undefined) {
    queryParams.push(params.expectedVersion);
  }

  const rows = await sql.unsafe(
    `UPDATE ${WORKSPACES_TABLE}
     SET state = $2::jsonb,
         version = version + 1,
         updated_at = now()
     WHERE id = $1
       ${statusClause}
       ${versionClause}
     RETURNING version, state`,
    queryParams,
  );

  if (!rows.length) {
    if (params.expectedVersion != null && params.expectedVersion !== undefined) {
      throw new Error("version conflict: workspace was modified concurrently");
    }
    throw new Error("workspace not found or not writable");
  }

  const row = rows[0] as any;
  return { version: Number(row.version), state: params.state };
}

export async function bumpStatus(
  sql: Sql,
  params: {
    workspaceId: string;
    status: string;
    setFinalizedAt?: boolean;
    clearFinalizedAt?: boolean;
  },
): Promise<{ version: number }> {
  const rows = await sql.unsafe(
    `UPDATE ${WORKSPACES_TABLE}
     SET status = $2,
         version = version + 1,
         updated_at = now(),
         finalized_at = CASE
           WHEN $3 THEN now()
           WHEN $4 THEN NULL
           ELSE finalized_at
         END
     WHERE id = $1
     RETURNING version`,
    [
      params.workspaceId,
      params.status,
      params.setFinalizedAt === true,
      params.clearFinalizedAt === true,
    ],
  );

  if (!rows.length) {
    throw new Error("workspace not found");
  }

  return { version: Number((rows[0] as any).version) };
}

export async function atomicMergePaths(
  sql: Sql,
  params: {
    workspaceId: string;
    paths: Record<string, unknown>;
    expectedVersion?: number | null;
  },
): Promise<{ version: number; state: Record<string, any> }> {
  const entries = Object.entries(params.paths);
  if (entries.length === 0) {
    throw new Error("merge requires at least one path");
  }

  for (const [, value] of entries) {
    assertValueSize(value);
  }

  let stateExpr = "state";
  const queryParams: any[] = [params.workspaceId];
  let paramIdx = 2;

  for (const [path, value] of entries) {
    const segments = pgArrayToSegments(pathToPgArray(path));
    stateExpr = buildDeepJsonbSetExpr(stateExpr, segments, `$${paramIdx}`);
    queryParams.push(value);
    paramIdx += 1;
  }

  const versionParamIdx = paramIdx;
  const versionClause = params.expectedVersion != null && params.expectedVersion !== undefined
    ? `AND version = $${versionParamIdx}`
    : "";
  if (params.expectedVersion != null && params.expectedVersion !== undefined) {
    queryParams.push(params.expectedVersion);
  }

  const rows = await sql.unsafe(
    `UPDATE ${WORKSPACES_TABLE}
     SET state = ${stateExpr},
         version = version + 1,
         updated_at = now()
     WHERE id = $1
       AND status = 'active'
       ${versionClause}
     RETURNING version, state`,
    queryParams,
  );

  if (!rows.length) {
    if (params.expectedVersion != null && params.expectedVersion !== undefined) {
      throw new Error("version conflict: workspace was modified concurrently");
    }
    throw new Error("workspace not found or not writable");
  }

  const row = rows[0] as any;
  let state = row.state ?? {};
  if (typeof state === "string") {
    try {
      state = JSON.parse(state);
    } catch {
      state = {};
    }
  }

  assertStateSize(state);
  return { version: Number(row.version), state };
}

export async function atomicMarkPending(
  sql: Sql,
  params: {
    workspaceId: string;
    fieldPath: string;
    reason: string;
    expectedVersion?: number | null;
  },
): Promise<{ version: number; state: Record<string, any> }> {
  return atomicJsonbSetPgPath(sql, {
    workspaceId: params.workspaceId,
    pgPath: pendingFieldPgArray(params.fieldPath),
    value: params.reason,
    expectedVersion: params.expectedVersion,
  });
}

export async function atomicPatchText(
  sql: Sql,
  params: {
    workspaceId: string;
    path: string;
    find: string;
    replace: string;
    expectedVersion?: number | null;
  },
): Promise<{ version: number; state: Record<string, any> }> {
  assertValueSize(params.replace);
  const pgPath = pathToPgArray(params.path);

  const versionClause = params.expectedVersion != null && params.expectedVersion !== undefined
    ? `AND version = $5`
    : "";
  const queryParams: any[] = [
    params.workspaceId,
    pgPath,
    params.find,
    params.replace,
  ];
  if (params.expectedVersion != null && params.expectedVersion !== undefined) {
    queryParams.push(params.expectedVersion);
  }

  const rows = await sql.unsafe(
    `UPDATE ${WORKSPACES_TABLE}
     SET state = jsonb_set(
           state,
           $2::text[],
           to_jsonb(replace(COALESCE(state #>> $2::text[], ''), $3, $4)),
           false
         ),
         version = version + 1,
         updated_at = now()
     WHERE id = $1
       AND status = 'active'
       AND position($3 in COALESCE(state #>> $2::text[], '')) > 0
       ${versionClause}
     RETURNING version, state`,
    queryParams,
  );

  if (!rows.length) {
    if (params.expectedVersion != null && params.expectedVersion !== undefined) {
      throw new Error("version conflict: workspace was modified concurrently");
    }
    throw new Error(`find text not found at path '${params.path}'`);
  }

  const row = rows[0] as any;
  let state = row.state ?? {};
  if (typeof state === "string") {
    try {
      state = JSON.parse(state);
    } catch {
      state = {};
    }
  }

  assertStateSize(state);
  return { version: Number(row.version), state };
}

export async function atomicAppend(
  sql: Sql,
  params: {
    workspaceId: string;
    path: string;
    value: unknown;
    expectedVersion?: number | null;
  },
): Promise<{ version: number; state: Record<string, any> }> {
  assertValueSize(params.value);
  const segments = pgArrayToSegments(pathToPgArray(params.path));
  const stateExpr = buildDeepJsonbSetAppendExpr("state", segments, "$2");

  const versionClause = params.expectedVersion != null && params.expectedVersion !== undefined
    ? `AND version = $3`
    : "";
  const queryParams: any[] = [params.workspaceId, params.value];
  if (params.expectedVersion != null && params.expectedVersion !== undefined) {
    queryParams.push(params.expectedVersion);
  }

  const rows = await sql.unsafe(
    `UPDATE ${WORKSPACES_TABLE}
     SET state = ${stateExpr},
         version = version + 1,
         updated_at = now()
     WHERE id = $1
       AND status = 'active'
       ${versionClause}
     RETURNING version, state`,
    queryParams,
  );

  if (!rows.length) {
    if (params.expectedVersion != null && params.expectedVersion !== undefined) {
      throw new Error("version conflict: workspace was modified concurrently");
    }
    throw new Error("workspace not found or not writable");
  }

  const row = rows[0] as any;
  let state = row.state ?? {};
  if (typeof state === "string") {
    try {
      state = JSON.parse(state);
    } catch {
      state = {};
    }
  }

  assertStateSize(state);
  return { version: Number(row.version), state };
}
