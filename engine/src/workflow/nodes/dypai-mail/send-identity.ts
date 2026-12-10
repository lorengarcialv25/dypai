/**
 * send-identity.ts — idempotent identity of one managed email send.
 *
 * The key is sha256(project_id | stable identity | step_id), where the stable
 * identity is the flow's explicit `idempotency_key` (e.g. the document key of
 * an invoice) or, by default, the execution id. The same key is used for:
 *
 *   - the provider's `Idempotency-Key` header (Resend keeps it 24 h: same key
 *     and payload ⇒ the original response, no second email);
 *   - a per-identity send lock (emailQuota.ts::acquireSendLock): one attempt
 *     at a time reserves, calls the provider and compensates;
 *   - the quota reservation (emailQuota.ts::reserveForSend, atomic in Redis):
 *     a retry reuses the slot reserved by the first attempt; once the
 *     provider accepts, the marker becomes `sent` and is never compensated;
 *   - correlation on the usage ledger row (billing.ts deduplicates by the
 *     provider's message id, not by this key).
 */
import { createHash } from "node:crypto";

export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

export function computeSendKey(projectId: string, identity: string, stepId: string): string {
  return createHash("sha256").update(`${projectId}|${identity}|${stepId}`).digest("hex");
}

/**
 * True only when the provider definitively refused the request without
 * sending anything, so giving the reserved slot back is safe. Timeouts,
 * network errors, aborts and 5xx are ambiguous (the email may have gone out):
 * the reservation and the key are kept so a retry reuses both. 409 means the
 * key already belongs to a send (different payload) or one is in flight.
 * 408 is a timeout. 429 is a refusal before processing.
 */
export function isDefinitiveRejection(error: unknown): boolean {
  const status = Number((error as { status?: unknown } | null)?.status);
  if (!Number.isInteger(status)) return false;
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}
