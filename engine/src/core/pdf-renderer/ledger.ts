/**
 * HM-972 (engine part) — usage ledger for managed PDF renders.
 *
 * One row in the control-plane `public.organization_usage_ledger` per PUBLISHED
 * document (the registry winner): metric `managed_pdf_renders`, quantity 1,
 * `doc_key` in metadata. Mirrors `dypai-mail/billing.ts::recordManagedEmailSend`
 * (same table, same CONFIG_DATABASE_URL connection, `polar_sync_status =
 * 'synced'` so nothing is charged through Polar while PDF is shadow-metered).
 *
 * IDEMPOTENCY: the ledger has no unique key usable for this (only the partial
 * index for `hourly_metering`), so the write is `INSERT … SELECT … WHERE NOT
 * EXISTS` keyed by (project_id, metric_code, metadata->>'doc_key'), serialized
 * per document with `pg_advisory_xact_lock` so concurrent writers cannot both
 * insert. Calling it again for an already-metered document is a no-op, which is
 * what lets a retry recover a ledger write that failed after the upload.
 * TODO(api): add the unique index proposed in
 * engine/docs/billing/HM-972-managed-pdf-ledger-unique.sql and switch to
 * ON CONFLICT DO NOTHING.
 */

import postgres from "postgres";
import type { Sql } from "postgres";
import { getSettings } from "../config";
import { logger } from "../logger";

export const MANAGED_PDF_METRIC_CODE = "managed_pdf_renders";

export interface ManagedPdfLedgerEntry {
  organizationId: string;
  projectId: string;
  docKey: string;
  subscriptionPlan: string;
  bucket: string;
  path: string;
  pages: number;
  sizeBytes: number;
  executionId?: string | null;
  workflowId?: string | null;
  endpointName?: string | null;
  nodeId?: string | null;
}

let ledgerDb: Sql | null = null;

/** Control-plane connection (same database the managed email ledger writes to). */
export function getPdfLedgerDb(): Sql | null {
  if (!ledgerDb) {
    const url = getSettings().CONFIG_DATABASE_URL;
    if (!url) return null;
    ledgerDb = postgres(url, { max: 2, idle_timeout: 30, connect_timeout: 10, prepare: false });
  }
  return ledgerDb;
}

/**
 * Write the ledger row for a published document unless it already exists.
 * Throws on database errors (the caller decides; the node fails retryably so
 * the next retry, which reuses the document, writes the missing row).
 */
export async function recordManagedPdfRender(
  db: Sql,
  entry: ManagedPdfLedgerEntry,
  options: { timeoutMs?: number } = {},
): Promise<{ inserted: boolean }> {
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? 5_000));
  const lockKey = `${MANAGED_PDF_METRIC_CODE}:${entry.projectId}:${entry.docKey}`;
  const metadata = {
    doc_key: entry.docKey,
    bucket: entry.bucket,
    path: entry.path,
    pages: entry.pages,
    size_bytes: entry.sizeBytes,
    execution_id: entry.executionId ?? null,
    workflow_id: entry.workflowId ?? null,
    endpoint_name: entry.endpointName ?? null,
    node_id: entry.nodeId ?? null,
  };

  const rows = await db.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    return tx`
      INSERT INTO public.organization_usage_ledger (
        organization_id, project_id, metric_code, quantity, quantity_unit,
        project_class, recorded_at, source, metadata, polar_sync_status
      )
      SELECT
        ${entry.organizationId}::uuid, ${entry.projectId}::uuid, ${MANAGED_PDF_METRIC_CODE}, 1, 'document',
        ${entry.subscriptionPlan}, NOW(), 'engine_managed_pdf', ${tx.json(metadata)}, 'synced'
      WHERE NOT EXISTS (
        SELECT 1 FROM public.organization_usage_ledger
        WHERE project_id = ${entry.projectId}::uuid
          AND metric_code = ${MANAGED_PDF_METRIC_CODE}
          AND metadata->>'doc_key' = ${entry.docKey}
      )
      RETURNING id
    `;
  });
  const inserted = rows.length > 0;
  if (inserted) logger.info(`[pdf] ledger: metered document project=${entry.projectId}`);
  return { inserted };
}
