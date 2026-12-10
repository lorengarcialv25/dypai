import postgres from "postgres";
import { getSettings } from "../../../core/config";
import { logger } from "../../../core/logger";
import type { NodeExecutionContext } from "../types";

/**
 * Durable usage metering for the managed email node. Mirrors
 * recordManagedAIUsage (ai/managed.ts): one row per successful send in the
 * control-plane `organization_usage_ledger`, which is the source of truth for
 * the dashboard "X / Y emails this month" widget and any billing aggregation.
 * The Redis counter (emailQuota.ts) is only the fast gate.
 *
 * Best-effort: a failure here is logged but never thrown — the email already
 * went out, so we must not fail the workflow over a metering write.
 *
 * Idempotent per delivery: the row carries `metadata.provider_message_id` (the
 * id the email provider returns; an idempotent replay returns the SAME id) and
 * is only inserted if no row of the same project has that id, under a
 * transaction-scoped advisory lock on it. `metadata.send_key` is kept for
 * correlation only: the same send key can legitimately produce a second real
 * email once the provider's 24 h idempotency window is over, and that one has
 * a new id and is counted. A retry after an ambiguous commit, a crash between
 * operations or a Redis outage never writes a second row for one delivery.
 * The lookup is bounded to the last 48 h (a replayed id can only come back
 * within the provider's 24 h window) to stay on the email index. The table
 * has no unique key for this yet — see docs/HM-973-managed-email-ledger-send-key.md.
 */

export const MANAGED_EMAIL_METRIC_CODE = "managed_email_sends";
/** First key of the advisory lock pair, namespacing it to managed email ("mail"). */
export const MANAGED_EMAIL_LOCK_NAMESPACE = 0x6d61696c;
const DELIVERY_LOOKBACK = "48 hours";

let billingDb: ReturnType<typeof postgres> | null = null;

/** Tests only: use a specific connection (or reset to lazy init with null). */
export function setBillingDbForTests(db: ReturnType<typeof postgres> | null): void {
  billingDb = db;
}

function getBillingDb() {
  if (!billingDb) {
    const url = getSettings().CONFIG_DATABASE_URL;
    if (!url) return null;
    billingDb = postgres(url, {
      max: 2,
      idle_timeout: 30,
      connect_timeout: 10,
      prepare: false,
    });
  }
  return billingDb;
}

export interface ManagedEmailUsage {
  organizationId: string;
  projectId: string;
  subscriptionPlan: string;
  recipients: number;
  ctx: NodeExecutionContext;
  /** Idempotency key of the send (correlation only). */
  sendKey?: string;
  /** Provider message id: the dedupe key of the row. */
  providerMessageId?: string;
}

/**
 * - "recorded": the ledger row was written.
 * - "duplicate": a row for this delivery (provider message id) already exists.
 * - "skipped": nothing to bill (no org) or billing DB not configured.
 * - "failed": the write failed (already logged); a retry may try again.
 */
export type ManagedEmailRecordResult = "recorded" | "duplicate" | "skipped" | "failed";

export async function recordManagedEmailSend(usage: ManagedEmailUsage): Promise<ManagedEmailRecordResult> {
  if (!usage.organizationId) return "skipped"; // dedicated mode / no org → nothing to bill

  const db = getBillingDb();
  if (!db) {
    logger.warn("[DYPAI Mail] CONFIG_DATABASE_URL missing; cannot record email usage");
    return "skipped";
  }

  const executionId = usage.ctx.context.currentUser?.execution_id || null;
  const workflowId = usage.ctx.context.currentUser?.workflow_id || null;
  const endpointName = usage.ctx.context.currentUser?.endpoint_name || null;
  const nodeId = usage.ctx.step?.id || null;

  const metadata = db.json({
    recipients: usage.recipients,
    execution_id: executionId,
    workflow_id: workflowId,
    endpoint_name: endpointName,
    node_id: nodeId,
    send_key: usage.sendKey || null,
    provider_message_id: usage.providerMessageId || null,
  });

  try {
    const messageId = usage.providerMessageId;
    if (!messageId) {
      // No delivery identity to deduplicate on (should not happen with a
      // successful provider answer): record it plainly.
      logger.warn("[DYPAI Mail] provider message id missing; recording usage without dedupe");
      await db`
        INSERT INTO public.organization_usage_ledger (
          organization_id, project_id, metric_code, quantity, quantity_unit,
          project_class, recorded_at, source, metadata, polar_sync_status
        )
        VALUES (
          ${usage.organizationId}::uuid, ${usage.projectId}::uuid, ${MANAGED_EMAIL_METRIC_CODE}, 1, 'email',
          ${usage.subscriptionPlan}, NOW(), 'engine_managed_email', ${metadata}, 'synced'
        )
      `;
      return "recorded";
    }

    const inserted = await db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${MANAGED_EMAIL_LOCK_NAMESPACE}::int, hashtext(${usage.projectId} || ':' || ${messageId}))`;
      return tx`
        INSERT INTO public.organization_usage_ledger (
          organization_id, project_id, metric_code, quantity, quantity_unit,
          project_class, recorded_at, source, metadata, polar_sync_status
        )
        SELECT
          ${usage.organizationId}::uuid, ${usage.projectId}::uuid, ${MANAGED_EMAIL_METRIC_CODE}, 1, 'email',
          ${usage.subscriptionPlan}, NOW(), 'engine_managed_email', ${metadata}, 'synced'
        WHERE NOT EXISTS (
          SELECT 1 FROM public.organization_usage_ledger
          WHERE organization_id = ${usage.organizationId}::uuid
            AND metric_code = ${MANAGED_EMAIL_METRIC_CODE}
            AND recorded_at > NOW() - ${DELIVERY_LOOKBACK}::interval
            AND project_id = ${usage.projectId}::uuid
            AND metadata->>'provider_message_id' = ${messageId}
        )
        RETURNING id
      `;
    });
    return inserted.length > 0 ? "recorded" : "duplicate";
  } catch (error) {
    logger.error("[DYPAI Mail] Failed to record email usage", error);
    return "failed";
  }
}
