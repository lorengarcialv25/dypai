import { projectDemandMetrics } from "../core/sql-metrics";
import { requestConfigStorage, requestDraftModeStorage, requestProjectIdStorage, requestSqlStorage, sql } from "../core/db";
import { gateOwnershipStorage } from "../core/gate-context";
import { aiBillingOriginStorage, currentAIBillingOrigin, parseAIBillingOrigin } from "../core/ai-billing-origin";
import { logger } from "../core/logger";
import { getProjectDb } from "../core/project-db";
import { getProjectConfig, isPoolMode } from "../core/project-config";
import { isProjectBillingSoftLocked } from "../core/billing-access";
import { orchestrator } from "../workflow/orchestrator";
import { describeRunFailure, type RunFailureDetails } from "../workflow/expectations";
import { hashWorkflow, tryGetEndpointExecutableWorkflow } from "../core/workflow-executable";
import type { WorkerPayload } from "./protocol";

export async function prepareWorkerPayload(payload: WorkerPayload): Promise<WorkerPayload> {
  // Capture before queue/thread serialization; live debug is still creator work.
  const aiBillingOrigin = currentAIBillingOrigin()
    ?? parseAIBillingOrigin(payload.aiBillingOrigin)
    ?? (payload.executionOptions?.debug ? "debug" : undefined);
  if (aiBillingOrigin !== payload.aiBillingOrigin) payload = { ...payload, aiBillingOrigin };
  if (!isPoolMode() || !payload.projectId) {
    return payload;
  }

  const scheduled = payload.data?.__trigger__?.source === "schedule";
  if (!scheduled && payload.projectConfig && payload.projectDatabaseUrl) {
    return payload;
  }

  const config = scheduled ? await getProjectConfig(payload.projectId) : payload.projectConfig ?? await getProjectConfig(payload.projectId);
  if (!config) {
    // Never mutate Redis from a consumer's project lookup: an unavailable
    // project may resume, and a concurrent activation can race this snapshot.
    throw new Error(`Project config not found for ${payload.projectId}`);
  }

  if (isProjectBillingSoftLocked(config)) {
    throw new Error(`Project billing access is paused for ${payload.projectId}`);
  }

  return {
    ...payload,
    projectConfig: config,
    projectDatabaseUrl: scheduled ? config.database_url : payload.projectDatabaseUrl || config.database_url,
  };
}

export async function withWorkerRuntime<T>(
  payload: WorkerPayload,
  run: (preparedPayload: WorkerPayload) => Promise<T>
): Promise<T> {
  const preparedPayload = await prepareWorkerPayload(payload);

  return aiBillingOriginStorage.run(preparedPayload.aiBillingOrigin, async () => {
    if (!isPoolMode() || !preparedPayload.projectId) {
      return run(preparedPayload);
    }

    const config = preparedPayload.projectConfig;
    if (!config) {
      throw new Error(`Project config not found for ${preparedPayload.projectId}`);
    }

    const projectSql = getProjectDb(
      preparedPayload.projectId,
      preparedPayload.projectDatabaseUrl || config.database_url,
      config.organization_id
    );

    return gateOwnershipStorage.run(new Set<string>(), () =>
      requestProjectIdStorage.run(preparedPayload.projectId, () =>
        requestConfigStorage.run(config, () =>
          requestDraftModeStorage.run(preparedPayload.draftMode === true, () =>
            requestSqlStorage.run(projectSql, () => run(preparedPayload))
          )
        )
      )
    );
  });
}

type ScheduleRunContext = {
  isSchedule: boolean;
  scheduleId?: string;
  scheduleRunId?: string | null;
  skipResult?: any;
  projectId?: string;
};

export async function startScheduleRunIfNeeded(
  payload: WorkerPayload,
  jobId?: string | null,
): Promise<ScheduleRunContext> {
  const trigger = payload.data?.__trigger__;
  if (trigger?.source !== "schedule") return { isSchedule: false };
  const scheduleId = trigger.schedule_id;
  const demand = projectDemandMetrics.forProject(payload.projectId || "", payload.projectConfig?.organization_id);
  demand.schedules.attempted++;
  projectDemandMetrics.observeScheduleArrival(demand, scheduleId, jobId);
  const skip = (reason: string): ScheduleRunContext => {
    demand.schedules.skipped++;
    logger.info("[Schedules] Skipping obsolete job", { scheduleId, projectId: payload.projectId, reason });
    return { isSchedule: true, scheduleId, projectId: payload.projectId,
      skipResult: { message: `Execution skipped: ${reason}`, reason } };
  };
  if (!scheduleId || !payload.workflowId) return skip("schedule_invalid");

  // Preflight + run admission are one transaction. Deletion/pause after its
  // commit does not cancel an already admitted execution. No workflow side
  // effects occur when this lookup or the bookkeeping INSERT fails.
  try { const result = await sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '2s'`;
    await tx`SET LOCAL statement_timeout = '5s'`;
    if (jobId) {
      // Serialize admission of the SAME occurrence across replicas. This is
      // not a promise of exactly-once external effects: an interrupted admitted
      // run is surfaced for investigation, never blindly replayed.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${scheduleId}:${jobId}`}, 411))`;
      const [previous] = await tx`SELECT status FROM system.schedule_runs WHERE schedule_id = ${scheduleId}::uuid AND job_id = ${jobId} LIMIT 1`;
      if (previous?.status === "success") return skip("schedule_already_completed");
      if (previous) throw new Error("Schedule occurrence already admitted; recovery requires checking its prior effects");
    }
    const [row] = await tx`
      SELECT s.project_id::text, s.endpoint_id::text, s.is_active, s.version,
        s.cron_expression, COALESCE(s.timezone, 'UTC') AS timezone, s.payload,
        e.is_active AS endpoint_active, e.name AS endpoint_name,
        to_jsonb(e)->'workflow' AS workflow,
        to_jsonb(e)->'workflow_code' AS workflow_code,
        to_jsonb(e)->>'workflow_hash' AS workflow_hash,
        to_jsonb(e)->>'source_hash' AS source_hash,
        to_jsonb(e)->>'compiler_version' AS compiler_version,
        to_jsonb(e)->'workflow_source' AS workflow_source,
        to_jsonb(e)->'workflow_registry_versions' AS workflow_registry_versions
      FROM system.schedules s JOIN system.endpoints e ON e.id = s.endpoint_id
      WHERE s.id = ${scheduleId}::uuid
      FOR SHARE OF s, e
    `;
    if (!row) return skip("schedule_missing");
    if (String(row.project_id) !== payload.projectId || String(row.endpoint_id) !== payload.workflowId) return skip("schedule_identity_mismatch");
    if (!row.is_active || row.endpoint_active === false) return skip("schedule_inactive");
    const workflow = tryGetEndpointExecutableWorkflow(row);
    const input = { ...(payload.data || {}) };
    delete input.__trigger__;
    if (!workflow || row.endpoint_name !== payload.endpointName
      || (trigger.schedule_version != null && Number(trigger.schedule_version) !== Number(row.version))
      || trigger.cron_expression !== row.cron_expression
      || (trigger.timezone || "UTC") !== row.timezone
      || hashWorkflow(workflow) !== hashWorkflow(payload.workflow)
      || hashWorkflow(row.payload || {}) !== hashWorkflow(input)) return skip("schedule_stale");
    const scheduleRunId = crypto.randomUUID();
    await tx`
      INSERT INTO system.schedule_runs (id, schedule_id, endpoint_id, scheduled_for, status, started_at, job_id)
      VALUES (${scheduleRunId}::uuid, ${scheduleId}::uuid, ${payload.workflowId}::uuid,
        NOW(), 'running', NOW(), ${jobId || null})
    `;
    return { isSchedule: true, scheduleId, scheduleRunId, projectId: payload.projectId };
  }) as ScheduleRunContext;
    if (result.scheduleRunId) demand.schedules.admitted++;
    return result;
  } catch (error) { demand.schedules.failed++; throw error; }
}

/** Postgres: the column named in the statement does not exist. */
export const UNDEFINED_COLUMN = "42703";

/**
 * Mark a schedule run failed. With a structured reason (DYP-266) the row also
 * gets `reason_code` + `error_detail`. No DDL runs here: the columns come from
 * the control-plane initializer (new projects) and the one-off backfill
 * (`scripts/backfill_run_failure_columns.py`) that the rollout runs BEFORE
 * flows with expectations can be published. A project that missed the
 * backfill keeps the legacy update so the run is never left `running`, and
 * says so loudly instead of degrading in silence.
 */
export async function markScheduleRunFailed(
  scheduleRunId: string,
  errorMessage: string,
  failure: RunFailureDetails = {},
  projectId?: string | null,
): Promise<void> {
  if (failure.reason_code || failure.error_detail) {
    try {
      await sql`
        UPDATE system.schedule_runs
        SET status = 'failed',
            finished_at = NOW(),
            error = ${errorMessage},
            reason_code = ${failure.reason_code ?? null},
            error_detail = ${sql.json((failure.error_detail ?? null) as any)}
        WHERE id = ${scheduleRunId}::uuid
      `;
      return;
    } catch (structuredError: any) {
      if (structuredError?.code !== UNDEFINED_COLUMN) throw structuredError;
      logger.error("[WorkerRuntime] schedule_runs lacks reason_code/error_detail: run scripts/backfill_run_failure_columns.py for this project; recording the failure without its structured reason", {
        scheduleRunId,
        projectId: projectId ?? null,
        reason_code: failure.reason_code,
      });
    }
  }
  await sql`
    UPDATE system.schedule_runs
    SET status = 'failed', finished_at = NOW(), error = ${errorMessage}
    WHERE id = ${scheduleRunId}::uuid
  `;
}

export async function finishScheduleRun(
  ctx: ScheduleRunContext,
  status: "success" | "failed",
  error?: string,
  failure: RunFailureDetails = {},
) {
  if (!ctx.isSchedule || !ctx.scheduleId) {
    return;
  }

  try {
    if (ctx.scheduleRunId) {
      if (status === "success") {
        await sql`
          UPDATE system.schedule_runs
          SET status = 'success', finished_at = NOW()
          WHERE id = ${ctx.scheduleRunId}::uuid
        `;
      } else {
        await markScheduleRunFailed(ctx.scheduleRunId, error || "Unknown error", failure, ctx.projectId);
      }
    }

    await sql`
      UPDATE system.schedules
      SET last_run_at = NOW(), last_status = ${status}
      WHERE id = ${ctx.scheduleId}::uuid
    `;
  } catch (finishError: any) {
    logger.error("[WorkerRuntime] Failed to update schedule_run", {
      scheduleId: ctx.scheduleId,
      scheduleRunId: ctx.scheduleRunId,
      status,
      error: finishError?.message || String(finishError),
    });
  }
}

export async function executeWorkerPayload(
  payload: WorkerPayload,
  options?: { jobId?: string | null }
): Promise<any> {
  return withWorkerRuntime(payload, async (preparedPayload) => {
    const scheduleRun = await startScheduleRunIfNeeded(preparedPayload, options?.jobId || null);
    if (scheduleRun.skipResult) {
      return scheduleRun.skipResult;
    }

    const effectiveIdentity =
      scheduleRun.scheduleRunId
        ? {
            ...(preparedPayload.identity || {}),
            execution_id: scheduleRun.scheduleRunId,
          }
        : preparedPayload.identity;

    try {
      const result = await orchestrator.executeWorkflow(
        preparedPayload.workflow,
        preparedPayload.data,
        effectiveIdentity,
        preparedPayload.projectId,
        preparedPayload.workflowId,
        preparedPayload.executionOptions
      );
      await finishScheduleRun(scheduleRun, "success");
      return result;
    } catch (error: any) {
      await finishScheduleRun(scheduleRun, "failed", error?.message || "Unknown error", describeRunFailure(error));
      throw error;
    }
  });
}
