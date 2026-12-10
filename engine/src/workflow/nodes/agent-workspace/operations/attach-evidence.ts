import type { NodeExecutionContext } from "../../types";
import { assertWorkspaceAccess, resolveWorkspaceId } from "../context";
import { ensureTables } from "../tables";
import { pathToPgArray, validatePath } from "../paths";
import { atomicAppend, assertValueSize, recordEvent, valuePreview } from "../utils";
import { EVIDENCE_TABLE } from "../constants";

const MAX_EVIDENCE_QUOTE_CHARS = 8_000;

function truncateQuote(quote: unknown): string | null {
  if (quote == null) return null;
  const text = String(quote);
  if (text.length <= MAX_EVIDENCE_QUOTE_CHARS) return text;
  return `${text.slice(0, MAX_EVIDENCE_QUOTE_CHARS)}…`;
}

export async function opAttachEvidence(ctx: NodeExecutionContext) {
  const { sql } = ctx;
  if (!sql) throw new Error("Database connection not available");

  await ensureTables(sql);

  const workspaceId = resolveWorkspaceId(ctx, ctx.input);
  await assertWorkspaceAccess(sql, workspaceId, ctx.context.currentUser || {}, {
    requireWritable: true,
  });

  const path = validatePath(ctx.input.path).join(".");
  const {
    source_type,
    source_id,
    chunk_id,
    quote,
    score,
    metadata = {},
  } = ctx.input;

  if (!source_type || typeof source_type !== "string") {
    throw new Error("source_type is required");
  }

  const safeQuote = truncateQuote(quote);

  const evidenceRows = await sql.unsafe(
    `INSERT INTO ${EVIDENCE_TABLE}
       (workspace_id, path, source_type, source_id, chunk_id, quote, score, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING id`,
    [
      workspaceId,
      path,
      source_type,
      source_id ?? null,
      chunk_id ?? null,
      safeQuote,
      score ?? null,
      metadata && typeof metadata === "object" ? metadata : {},
    ],
  );

  const evidenceId = (evidenceRows[0] as any).id;
  const lightRef = {
    evidence_id: evidenceId,
    chunk_id: chunk_id ?? null,
    quote: safeQuote,
    source_type,
    source_id: source_id ?? null,
    score: score ?? null,
  };
  assertValueSize(lightRef);

  const evidenceStatePath = `evidence.${path}`;

  const result = await atomicAppend(sql, {
    workspaceId,
    path: evidenceStatePath,
    value: lightRef,
    expectedVersion: ctx.input.expected_version,
  });

  await recordEvent(sql, {
    workspaceId,
    version: result.version,
    operation: "attach_evidence",
    path: evidenceStatePath,
    valuePreview: valuePreview(lightRef),
    metadata: { evidence_id: evidenceId },
  });

  return {
    ok: true,
    workspace_id: workspaceId,
    version: result.version,
    evidence_id: evidenceId,
  };
}
