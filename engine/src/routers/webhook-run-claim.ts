/**
 * Webhook delivery claim / finish helpers.
 *
 * Separates two concepts that used to share one column:
 * - `event_key`  — historical provider event id (nullable, non-unique, kept forever)
 * - `dedup_key`  — live reservation (unique while running/pending/success/rejected)
 *
 * On failure the reservation is cleared (`dedup_key = NULL`) so the provider can
 * retry. On success/rejected the reservation stays, blocking re-execution.
 *
 * `expect_failed` (DYP-266) is a THIRD terminal: the workflow ran, its side
 * effects happened, and only the flow's `.expect(...)` did not hold. A retry
 * would run the effects again, so the reservation stays, the row keeps
 * `status = 'failed'` with its structured reason, and `response_payload`
 * stores the acknowledgement the provider received so a re-delivery replays
 * it instead of executing. The marker is `status = 'failed' AND dedup_key
 * kept AND response_payload IS NOT NULL` — it needs no column newer than the
 * table itself.
 */

import { sql } from "../core/db";
import { logger } from "../core/logger";
import type { RunFailureDetails } from "../workflow/expectations";

export type WebhookClaimDecision =
  | {
      kind: "execute";
      runId: string;
      attemptNumber: number;
      eventKey: string | null;
    }
  | {
      kind: "success_replay";
      runId: string;
      responsePayload: unknown;
    }
  | {
      /** Terminal `failed / expect_failed` for this event: acknowledged, never re-executed. */
      kind: "expect_failed_replay";
      runId: string;
      responsePayload: unknown;
    }
  | {
      kind: "in_flight";
      runId: string | null;
    }
  | {
      /** Effects may have completed: operator reconciliation, never TTL retry. */
      kind: "reconciliation_required";
      runId: string;
    }
  | {
      kind: "exhausted";
      runId: string;
      attemptNumber: number;
    };

export type WebhookClaimOptions = {
  webhookId: string;
  endpointId: string | null;
  executionId: string;
  triggerPayload: string;
  eventKey: string | null;
  /** Max attempts including the first. Only enforced when attemptCapEnforced. */
  attemptCap: number;
  attemptCapEnforced: boolean;
  /** Seconds after which a running/pending claim is considered stale. */
  claimTtlSeconds: number;
  /** Persisted BEFORE execution. A stale run must not repeat uncertain effects. */
  protectEffects?: boolean;
};

const PROTECTED_RESERVATION = { _dypai_replay_policy: "manual_on_uncertain" };

export class WebhookTerminalPersistenceError extends Error {
  constructor() {
    super("Webhook terminal could not be confirmed; reconciliation required");
    this.name = "WebhookTerminalPersistenceError";
  }
}

/** A 2xx is only safe after a confirmed write. Retries never execute nodes. */
async function persistTerminal(write: () => Promise<void>): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await write(); return; }
    catch (error) {
      if (attempt === 2) {
        logger.error("[Webhook] terminal persistence exhausted; retain reservation for reconciliation", error);
        throw new WebhookTerminalPersistenceError();
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

export async function ensureWebhookRunSchema(_projectId: string | null): Promise<boolean> {
  // Imported lazily via the Map cache in webhooks.ts — this function is the
  // actual DDL body so both old and new callers share one implementation.
  try {
    await sql`ALTER TABLE system.webhook_runs ADD COLUMN IF NOT EXISTS dedup_key TEXT`;
    await sql`ALTER TABLE system.webhook_runs ADD COLUMN IF NOT EXISTS event_key TEXT`;
    await sql`
      ALTER TABLE system.webhook_runs
      ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1
    `;
    await sql`
      CREATE UNIQUE INDEX IF NOT EXISTS webhook_runs_dedup_uniq
      ON system.webhook_runs (webhook_id, dedup_key)
      WHERE dedup_key IS NOT NULL
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_webhook_runs_event_key
      ON system.webhook_runs (webhook_id, event_key, received_at DESC)
      WHERE event_key IS NOT NULL
    `;
    // Backfill event_key from historical dedup_key rows (idempotent).
    await sql`
      UPDATE system.webhook_runs
      SET event_key = dedup_key
      WHERE event_key IS NULL
        AND dedup_key IS NOT NULL
    `;
    return true;
  } catch (err: any) {
    logger.warn(
      `[Webhook] run schema ensure failed (dedup skipped, will retry): ${err?.message}`,
    );
    return false;
  }
}

async function findSuccessByEvent(
  webhookId: string,
  eventKey: string,
): Promise<{ id: string; response_payload: unknown } | null> {
  const rows = await sql<{ id: string; response_payload: unknown }[]>`
    SELECT id::text AS id, response_payload
    FROM system.webhook_runs
    WHERE webhook_id = ${webhookId}::uuid
      AND status = 'success'
      AND (
        event_key = ${eventKey}
        OR (event_key IS NULL AND dedup_key = ${eventKey})
      )
    ORDER BY received_at DESC
    LIMIT 1
  `;
  return rows[0] || null;
}

async function findExpectFailedByEvent(
  webhookId: string,
  eventKey: string,
): Promise<{ id: string; response_payload: unknown } | null> {
  const rows = await sql<{ id: string; response_payload: unknown }[]>`
    SELECT id::text AS id, response_payload
    FROM system.webhook_runs
    WHERE webhook_id = ${webhookId}::uuid
      AND status = 'failed'
      AND dedup_key = ${eventKey}
      AND response_payload IS NOT NULL
    ORDER BY received_at DESC
    LIMIT 1
  `;
  return rows[0] || null;
}

async function findActiveByEvent(
  webhookId: string,
  eventKey: string,
): Promise<{ id: string; status: string; started_at: Date | string | null; replay_policy: string | null } | null> {
  const rows = await sql<
    { id: string; status: string; started_at: Date | string | null; replay_policy: string | null }[]
  >`
    SELECT id::text AS id, status, started_at,
           response_payload->>'_dypai_replay_policy' AS replay_policy
    FROM system.webhook_runs
    WHERE webhook_id = ${webhookId}::uuid
      AND status IN ('running', 'pending')
      AND (
        dedup_key = ${eventKey}
        OR event_key = ${eventKey}
        OR (event_key IS NULL AND dedup_key = ${eventKey})
      )
    ORDER BY received_at DESC
    LIMIT 1
  `;
  return rows[0] || null;
}

async function reclaimStaleClaim(
  runId: string,
  reason: string,
): Promise<void> {
  await sql`
    UPDATE system.webhook_runs
    SET status = 'failed',
        finished_at = NOW(),
        error = ${reason},
        dedup_key = NULL
    WHERE id = ${runId}::uuid
      AND status IN ('running', 'pending')
      AND COALESCE(response_payload->>'_dypai_replay_policy', '') <> 'manual_on_uncertain'
  `;
}

async function nextAttemptNumber(
  webhookId: string,
  eventKey: string,
): Promise<number> {
  const rows = await sql<{ n: number }[]>`
    SELECT COALESCE(MAX(attempt_number), 0)::int AS n
    FROM system.webhook_runs
    WHERE webhook_id = ${webhookId}::uuid
      AND (
        event_key = ${eventKey}
        OR (event_key IS NULL AND dedup_key = ${eventKey})
      )
  `;
  return Number(rows[0]?.n || 0) + 1;
}

function isStale(
  startedAt: Date | string | null | undefined,
  ttlSeconds: number,
): boolean {
  if (!startedAt || ttlSeconds <= 0) return false;
  const started = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (Number.isNaN(started.getTime())) return false;
  return Date.now() - started.getTime() > ttlSeconds * 1000;
}

/**
 * Claim a delivery attempt. When `eventKey` is null, inserts a plain run row
 * with no reservation (non-deduped delivery).
 */
export async function claimWebhookRun(
  options: WebhookClaimOptions,
): Promise<WebhookClaimDecision> {
  const {
    webhookId,
    endpointId,
    executionId,
    triggerPayload,
    eventKey,
    attemptCap,
    attemptCapEnforced,
    claimTtlSeconds,
    protectEffects = false,
  } = options;
  const reservation = sql.json((protectEffects ? PROTECTED_RESERVATION : null) as any);

  if (!eventKey) {
    const rows = await sql<{ id: string }[]>`
      INSERT INTO system.webhook_runs (
        id, webhook_id, endpoint_id, request_id, status,
        received_at, started_at, trigger_payload, attempt_number, response_payload
      )
      VALUES (
        ${executionId}::uuid, ${webhookId}::uuid,
        ${endpointId}::uuid, ${executionId}::uuid, 'running',
        NOW(), NOW(), ${triggerPayload}, 1, ${reservation}
      )
      RETURNING id::text AS id
    `;
    return {
      kind: "execute",
      runId: rows[0]?.id || executionId,
      attemptNumber: 1,
      eventKey: null,
    };
  }

  // 1. Success short-circuit
  const priorSuccess = await findSuccessByEvent(webhookId, eventKey);
  if (priorSuccess) {
    return {
      kind: "success_replay",
      runId: priorSuccess.id,
      responsePayload: priorSuccess.response_payload,
    };
  }

  // 1b. Terminal expectation failure: the work ran, only its postcondition
  // failed. Acknowledge again; never execute the effects twice (DYP-266).
  const priorExpectFailed = await findExpectFailedByEvent(webhookId, eventKey);
  if (priorExpectFailed) {
    return {
      kind: "expect_failed_replay",
      runId: priorExpectFailed.id,
      responsePayload: priorExpectFailed.response_payload,
    };
  }

  // 2. In-flight / stale reclaim
  const active = await findActiveByEvent(webhookId, eventKey);
  if (active) {
    if (isStale(active.started_at, claimTtlSeconds)) {
      if (active.replay_policy === PROTECTED_RESERVATION._dypai_replay_policy) {
        return { kind: "reconciliation_required", runId: active.id };
      }
      await reclaimStaleClaim(active.id, "stale_claim_reclaimed");
    } else {
      return { kind: "in_flight", runId: active.id };
    }
  }

  // 3. Attempt cap
  const attemptNumber = await nextAttemptNumber(webhookId, eventKey);
  if (attemptCapEnforced && attemptNumber > attemptCap) {
    // Keep / create a rejected reservation so further provider retries get 200.
    const existingRejected = await sql<{ id: string }[]>`
      SELECT id::text AS id
      FROM system.webhook_runs
      WHERE webhook_id = ${webhookId}::uuid
        AND status = 'rejected'
        AND (
          event_key = ${eventKey}
          OR dedup_key = ${eventKey}
        )
      ORDER BY received_at DESC
      LIMIT 1
    `;
    let rejectedId = existingRejected[0]?.id;
    if (!rejectedId) {
      const inserted = await sql<{ id: string }[]>`
        INSERT INTO system.webhook_runs (
          id, webhook_id, endpoint_id, request_id, status,
          received_at, started_at, finished_at, trigger_payload,
          dedup_key, event_key, attempt_number, error
        )
        VALUES (
          ${executionId}::uuid, ${webhookId}::uuid,
          ${endpointId}::uuid, ${executionId}::uuid, 'rejected',
          NOW(), NOW(), NOW(), ${triggerPayload},
          ${eventKey}, ${eventKey}, ${attemptNumber},
          ${`attempt_cap_exhausted:${attemptCap}`}
        )
        ON CONFLICT (webhook_id, dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
        RETURNING id::text AS id
      `;
      rejectedId = inserted[0]?.id;
      if (!rejectedId) {
        // Race: another replica wrote the rejected/success reservation.
        const again = await findSuccessByEvent(webhookId, eventKey);
        if (again) {
          return {
            kind: "success_replay",
            runId: again.id,
            responsePayload: again.response_payload,
          };
        }
        const [rej] = await sql<{ id: string }[]>`
          SELECT id::text AS id FROM system.webhook_runs
          WHERE webhook_id = ${webhookId}::uuid
            AND (dedup_key = ${eventKey} OR event_key = ${eventKey})
            AND status = 'rejected'
          ORDER BY received_at DESC LIMIT 1
        `;
        rejectedId = rej?.id || executionId;
      }
    }
    return {
      kind: "exhausted",
      runId: rejectedId || executionId,
      attemptNumber,
    };
  }

  // 4. Claim reservation
  const claimed = await sql<{ id: string }[]>`
    INSERT INTO system.webhook_runs (
      id, webhook_id, endpoint_id, request_id, status,
      received_at, started_at, trigger_payload,
      dedup_key, event_key, attempt_number, response_payload
    )
    VALUES (
      ${executionId}::uuid, ${webhookId}::uuid,
      ${endpointId}::uuid, ${executionId}::uuid, 'running',
      NOW(), NOW(), ${triggerPayload},
      ${eventKey}, ${eventKey}, ${attemptNumber}, ${reservation}
    )
    ON CONFLICT (webhook_id, dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
    RETURNING id::text AS id
  `;

  if (claimed.length === 0) {
    const success = await findSuccessByEvent(webhookId, eventKey);
    if (success) {
      return {
        kind: "success_replay",
        runId: success.id,
        responsePayload: success.response_payload,
      };
    }
    const expectFailed = await findExpectFailedByEvent(webhookId, eventKey);
    if (expectFailed) {
      return {
        kind: "expect_failed_replay",
        runId: expectFailed.id,
        responsePayload: expectFailed.response_payload,
      };
    }
    const stillActive = await findActiveByEvent(webhookId, eventKey);
    if (stillActive) {
      return { kind: "in_flight", runId: stillActive.id };
    }
    // Rejected reservation held by another replica
    const [rej] = await sql<{ id: string; attempt_number: number }[]>`
      SELECT id::text AS id, attempt_number
      FROM system.webhook_runs
      WHERE webhook_id = ${webhookId}::uuid
        AND (dedup_key = ${eventKey} OR event_key = ${eventKey})
        AND status = 'rejected'
      ORDER BY received_at DESC LIMIT 1
    `;
    if (rej) {
      return {
        kind: "exhausted",
        runId: rej.id,
        attemptNumber: Number(rej.attempt_number) || attemptNumber,
      };
    }
    return { kind: "in_flight", runId: null };
  }

  return {
    kind: "execute",
    runId: claimed[0]!.id,
    attemptNumber,
    eventKey,
  };
}

export async function finishWebhookRunSuccess(
  runId: string,
  responsePayload: unknown,
): Promise<void> {
  // Pass the object through postgres.js so JSONB stores an object, not a
  // double-encoded JSON string (which would break success_replay bodies).
  await persistTerminal(async () => {
    const rows = await sql`
      UPDATE system.webhook_runs
      SET status = 'success',
          finished_at = NOW(),
          response_payload = ${sql.json(responsePayload as any)}
      WHERE id = ${runId}::uuid
      RETURNING id
    `;
    if (rows.length !== 1) throw new Error("Webhook run missing during terminal write");
  });
}

/** Postgres: the column named in the statement does not exist. */
const UNDEFINED_COLUMN = "42703";

/**
 * Ordinary failure: clear the reservation so provider retries can claim a new
 * attempt (event_key is kept for history).
 *
 * `expect_failed` (DYP-266): the effects already happened, so the reservation
 * STAYS and `response_payload` stores the acknowledgement returned to the
 * provider; the next delivery of the same event replays it. The structured
 * columns are written when present; a project that missed the backfill keeps
 * the terminal marker (status + dedup_key + response_payload) and logs the gap
 * instead of degrading in silence.
 */
export async function finishWebhookRunFailure(
  runId: string,
  errorMessage: string,
  failure: RunFailureDetails = {},
  terminalResponse?: unknown,
): Promise<void> {
  await persistTerminal(() => writeWebhookRunFailure(runId, errorMessage, failure, terminalResponse));
}

async function writeWebhookRunFailure(
  runId: string,
  errorMessage: string,
  failure: RunFailureDetails,
  terminalResponse?: unknown,
): Promise<void> {
  if (failure.reason_code === "expect_failed") {
    const payload = sql.json((terminalResponse ?? { ok: false, code: "EXPECT_FAILED", reason_code: "expect_failed" }) as any);
    try {
      const rows = await sql`
        UPDATE system.webhook_runs
        SET status = 'failed',
            finished_at = NOW(),
            error = ${errorMessage},
            reason_code = ${failure.reason_code},
            error_detail = ${sql.json((failure.error_detail ?? null) as any)},
            response_payload = ${payload}
        WHERE id = ${runId}::uuid
        RETURNING id
      `;
      if (rows.length !== 1) throw new Error("Webhook run missing during terminal write");
      return;
    } catch (structuredError: any) {
      if (structuredError?.code !== UNDEFINED_COLUMN) throw structuredError;
      logger.error("[Webhook] webhook_runs lacks reason_code/error_detail: run scripts/backfill_run_failure_columns.py for this project; keeping the terminal expect_failed marker without its structured reason", {
        runId,
      });
    }
    const rows = await sql`
      UPDATE system.webhook_runs
      SET status = 'failed',
          finished_at = NOW(),
          error = ${errorMessage},
          response_payload = ${payload}
      WHERE id = ${runId}::uuid
      RETURNING id
    `;
    if (rows.length !== 1) throw new Error("Webhook run missing during terminal write");
    return;
  }
  if (failure.reason_code || failure.error_detail) {
    try {
      const rows = await sql`
        UPDATE system.webhook_runs
        SET status = 'failed', finished_at = NOW(), error = ${errorMessage},
            dedup_key = NULL, response_payload = NULL,
            reason_code = ${failure.reason_code ?? null},
            error_detail = ${sql.json((failure.error_detail ?? null) as any)}
        WHERE id = ${runId}::uuid RETURNING id
      `;
      if (rows.length !== 1) throw new Error("Webhook run missing during terminal write");
      return;
    } catch (error: any) {
      if (error?.code !== UNDEFINED_COLUMN) throw error;
      logger.error("[Webhook] webhook_runs lacks reason_code/error_detail; run scripts/backfill_run_failure_columns.py", { runId });
    }
  }
  const rows = await sql`
    UPDATE system.webhook_runs
    SET status = 'failed',
        finished_at = NOW(),
        error = ${errorMessage},
        dedup_key = NULL,
        response_payload = NULL
    WHERE id = ${runId}::uuid
    RETURNING id
  `;
  if (rows.length !== 1) throw new Error("Webhook run missing during terminal write");
}
