import { sql } from "./db";
import { getSettings } from "./config";
import { getProjectConfig, isPoolMode } from "./project-config";
import { isProjectBillingSoftLocked } from "./billing-access";
import { currentProjectId } from "./current-project";
import { logger } from "./logger";
import { tryGetEndpointExecutableWorkflow } from "./workflow-executable";
import { buildTriggerIdentity } from "../workflow/execution-identity";
import { listArmedSchedules, removeScheduleRepeatableJob, upsertScheduleRepeatableJob } from "../workers/queue";
import type { ArmedScheduleSnapshot } from "../workers/queue";
import type { WorkerPayload } from "../workers/protocol";
import { withScheduleMutation, ScheduleMutationBusyError } from "./schedule-mutation";
import { hashWorkflow } from "./workflow-executable";

type ScheduleRow = {
  id: string;
  project_id: string;
  endpoint_id: string;
  cron_expression: string;
  timezone: string | null;
  is_active: boolean;
  endpoint_is_active: boolean | null;
  payload: Record<string, unknown> | null;
  scheduler_job_key: string | null;
  sync_status: string | null;
  version: number;
  endpoint_name: string | null;
  workflow: any;
  workflow_hash: string | null;
  source_hash: string | null;
  compiler_version: string | null;
  workflow_source: any;
  workflow_registry_versions: any;
  workflow_code: any;
};

const SERVICE_IDENTITY = {
  id: "00000000-0000-0000-0000-000000000000",
  role: "service_role",
  app_role: "admin",
  email: "system@dypai.app",
  is_service_role: true,
};

const getScheduleById = async (scheduleId: string): Promise<ScheduleRow | null> => {
  const rows = await sql<ScheduleRow[]>`
    SELECT
      s.id,
      s.project_id::text AS project_id,
      s.endpoint_id::text AS endpoint_id,
      s.cron_expression,
      s.timezone,
      s.is_active,
      s.payload,
      s.scheduler_job_key,
      to_jsonb(s)->>'sync_status' AS sync_status,
      s.version,
      e.name AS endpoint_name,
      to_jsonb(e)->'workflow' AS workflow,
      to_jsonb(e)->>'workflow_hash' AS workflow_hash,
      to_jsonb(e)->>'source_hash' AS source_hash,
      to_jsonb(e)->>'compiler_version' AS compiler_version,
      to_jsonb(e)->'workflow_source' AS workflow_source,
      to_jsonb(e)->'workflow_registry_versions' AS workflow_registry_versions,
      to_jsonb(e)->'workflow_code' AS workflow_code,
      e.is_active AS endpoint_is_active
    FROM system.schedules s
    LEFT JOIN system.endpoints e ON e.id = s.endpoint_id
    WHERE s.id = ${scheduleId}
    LIMIT 1
  `;
  return rows[0] || null;
};

const ensureProjectIsolation = (schedule: ScheduleRow) => {
  const settings = getSettings();
  if (String(schedule.project_id) !== (isPoolMode() ? currentProjectId() : String(settings.PROJECT_ID))) {
    throw new Error(
      `Schedule ${schedule.id} belongs to another project (${schedule.project_id})`
    );
  }
};

const updateSchedulerKey = async (scheduleId: string, schedulerJobKey: string | null) => {
  await sql`
    UPDATE system.schedules
    SET scheduler_job_key = ${schedulerJobKey}, sync_status = 'synced',
        last_sync_error = NULL, last_synced_at = NOW()
    WHERE id = ${scheduleId}
  `;
};

const buildScheduledPayload = (schedule: ScheduleRow): WorkerPayload => {
  const scheduleInput = schedule.payload && typeof schedule.payload === "object"
    ? schedule.payload
    : {};

  const workflow = tryGetEndpointExecutableWorkflow({
    workflow: schedule.workflow,
    workflow_hash: schedule.workflow_hash,
    source_hash: schedule.source_hash,
    compiler_version: schedule.compiler_version,
    workflow_source: schedule.workflow_source,
    workflow_registry_versions: schedule.workflow_registry_versions,
    workflow_code: schedule.workflow_code,
  });

  // Compute ownership requires the bare system.endpoints.name. A synthetic
  // schedule:<id> label is fine for job routing/logs, but must never be used as
  // artifact_endpoint_id — that would 403 against manifest.endpointId.
  const canonicalEndpointName =
    typeof schedule.endpoint_name === "string" ? schedule.endpoint_name.trim() : "";
  const routeLabel = canonicalEndpointName || `schedule:${schedule.id}`;

  // Prefer the shared constructor so schedule never invents a different
  // ownership convention than HTTP/webhook/debug. Without a canonical name
  // we keep the route label only and omit Compute ownership (fail-closed later).
  const identity = canonicalEndpointName
    ? buildTriggerIdentity({
      base: SERVICE_IDENTITY,
      artifactEndpointId: canonicalEndpointName,
      endpointName: routeLabel,
      triggerSource: "schedule",
      workflowId: schedule.endpoint_id,
    })
    : {
      ...SERVICE_IDENTITY,
      trigger_source: "schedule",
      endpoint_name: routeLabel,
    };

  return {
    endpointName: routeLabel,
    workflow: workflow!,
    workflowId: schedule.endpoint_id,
    projectId: String(schedule.project_id),
    identity,
    priority: 1,
    data: {
      ...scheduleInput,
      "__trigger__": {
        source: "schedule",
        auth_method: "service_role",
        schedule_id: schedule.id,
        cron_expression: schedule.cron_expression,
        timezone: schedule.timezone || "UTC",
        // Reconciliation markers (DYP-411): lets a later pass tell "same
        // definition" from "edited" without re-arming, and never lets an older
        // row overwrite a scheduler armed from a newer one.
        schedule_version: schedule.version,
        workflow_hash: hashWorkflow(workflow),
      },
    },
  };
};

/**
 * Is the platform currently willing to serve this project?
 *
 * `getProjectConfig` resolves against `projects` filtered by `is_active = true`,
 * so null means missing/inactive. Billing restrictions are checked separately.
 * Infrastructure errors throw: never convert unavailability into a disarm.
 *
 * Only meaningful in pool mode; a single-tenant engine only ever serves its own
 * project, so there is nothing to gate on.
 */
const isProjectServable = async (projectId: string): Promise<boolean> => {
  if (!isPoolMode()) return true;
  if (!projectId) return true;
  const config = await getProjectConfig(projectId);
  return Boolean(config && !isProjectBillingSoftLocked(config));
};

const assertScheduleRuntimeReady = () => {
  const settings = getSettings();
  if (settings.WORKER_MODE !== "distributed") {
    throw new Error(
      "Schedule sync requires WORKER_MODE=distributed (BullMQ). " +
        "Cron schedules cannot be armed in local/in-process worker mode."
    );
  }
  if (!settings.REDIS_URL && !settings.REDIS_SENTINELS) {
    throw new Error(
      "Schedule sync requires REDIS_URL to be configured. " +
        "BullMQ repeatable jobs cannot be created without Redis."
    );
  }
};

const syncScheduleUnlocked = async (scheduleId: string) => {

  const schedule = await getScheduleById(scheduleId);
  if (!schedule) {
    // The ID can have been captured before an endpoint CASCADE delete.
    const projectId = isPoolMode() ? currentProjectId() : String(getSettings().PROJECT_ID);
    const armed = (await listArmedSchedules()).find((item) => item.scheduleId === scheduleId);
    if (armed && armed.projectId !== projectId) throw new Error("Schedule belongs to another project");
    if (armed) await removeScheduleRepeatableJob({ scheduleId, projectId, schedulerJobKey: `schedule:${scheduleId}` });
    return { schedule_id: scheduleId, active: false, action: "removed", scheduler_job_key: null };
  }

  ensureProjectIsolation(schedule);

  // The project's own state gates the schedule too. Pausing a project (unpaid,
  // trial expired, an unassigned pool slot) used to leave its repeatable jobs
  // armed forever: they kept firing, failed to resolve a config that filters on
  // is_active, and produced ~32 dead executions a day across 5 projects.
  //
  // We deliberately do NOT flip system.schedules.is_active here. That column is
  // the USER's intent ("send this reminder every morning"); the repeatable job is
  // OUR bookkeeping. Overwriting the former to express the latter would lose the
  // difference between "the coach turned it off" and "we paused it for
  // non-payment", and resuming would switch back on things the coach had
  // deliberately disabled. So the row stays as the user left it and this same
  // function re-arms the job the moment the project is active again — which is
  // what makes a single `sync` call work in both directions.
  const projectIsServable = await isProjectServable(String(schedule.project_id));

  if (!schedule.is_active || schedule.endpoint_is_active === false || !projectIsServable || !schedule.endpoint_name || !tryGetEndpointExecutableWorkflow(schedule)) {
    await removeScheduleRepeatableJob({
      scheduleId: schedule.id,
      projectId: String(schedule.project_id),
      schedulerJobKey: schedule.scheduler_job_key,
      cronExpression: schedule.cron_expression,
      timezone: schedule.timezone,
    });
    await updateSchedulerKey(schedule.id, null);
    return {
      schedule_id: schedule.id,
      version: schedule.version,
      active: false,
      action: "removed",
      reason: !projectIsServable
        ? "project_inactive"
        : !schedule.is_active
          ? "schedule_inactive"
          : schedule.endpoint_is_active === false ? "endpoint_inactive" : "endpoint_not_executable",
      scheduler_job_key: null,
    };
  }

  const schedulerJobKey = await upsertScheduleRepeatableJob({
    scheduleId: schedule.id,
    cronExpression: schedule.cron_expression,
    timezone: schedule.timezone || "UTC",
    previousJobKey: schedule.scheduler_job_key,
    payload: buildScheduledPayload(schedule),
  });

  await updateSchedulerKey(schedule.id, schedulerJobKey);

  return {
    schedule_id: schedule.id,
    version: schedule.version,
    active: true,
    action: "upserted",
    scheduler_job_key: schedulerJobKey,
    cron_expression: schedule.cron_expression,
    timezone: schedule.timezone || "UTC",
  };
};

export const syncScheduleById = async (scheduleId: string) => {
  assertScheduleRuntimeReady();
  return withScheduleMutation(() => syncScheduleUnlocked(scheduleId));
};

// ─── Reconciliation (DYP-411) ────────────────────────────────────────────────
//
// system.schedules is the durable definition; the BullMQ job scheduler in
// Redis is our bookkeeping. Redis can lose it (failover, flush, migration)
// while the row still says "synced", and a pool engine never re-arms at boot
// because it cannot enumerate projects. The control plane owns the tick and
// calls this per project; here we compute the DIFFERENCE between what the
// rows want and what Redis has, and touch only that:
//   - arm what is desired and missing, re-arm what changed (pattern/tz/version/hash)
//   - disarm what exists but is no longer desired (inactive row/endpoint, paused project)
//   - remove orphans: schedulers of this project whose row is gone (CASCADE delete)
//   - never overwrite a scheduler armed from a NEWER row version (concurrent edit)
// Identical definitions are left alone: an identical upsert keeps the next
// fire, but leaving it alone also keeps the pass cheap and provably inert.

export type ScheduleReconcileAction =
  | "armed" | "updated" | "disarmed" | "orphan_removed"
  | "unchanged" | "unchanged_inactive" | "skipped_newer_scheduler" | "error";

export interface ScheduleReconcilePlanItem {
  schedule_id: string;
  action: ScheduleReconcileAction;
  reason?: string;
  armed_version?: number | null;
  row_version?: number | null;
}

type DesiredSchedule = {
  id: string;
  desired: boolean;
  reason?: string;
  cron_expression: string;
  timezone: string;
  version: number;
  workflow_hash: string | null;
};

/** Pure: rows of ONE project vs the armed schedulers of that project. */
export const planScheduleReconciliation = (
  projectId: string,
  rows: DesiredSchedule[],
  armed: ArmedScheduleSnapshot[],
  options: { authoritative?: boolean } = {},
): ScheduleReconcilePlanItem[] => {
  const byId = new Map<string, ArmedScheduleSnapshot>();
  for (const item of armed) {
    if (item.scheduleId) byId.set(item.scheduleId, item);
  }
  const plan: ScheduleReconcilePlanItem[] = [];
  const known = new Set<string>();
  for (const row of rows) {
    known.add(row.id);
    const existing = byId.get(row.id);
    if (!options.authoritative && existing && existing.scheduleVersion != null && existing.scheduleVersion > row.version) {
      plan.push({
        schedule_id: row.id, action: "skipped_newer_scheduler",
        armed_version: existing.scheduleVersion, row_version: row.version,
        reason: "scheduler was armed from a newer row version; this reader is stale",
      });
      continue;
    }
    if (!row.desired) {
      plan.push(existing
        ? { schedule_id: row.id, action: "disarmed", reason: row.reason }
        : { schedule_id: row.id, action: "unchanged_inactive", reason: row.reason });
      continue;
    }
    if (!existing) {
      plan.push({ schedule_id: row.id, action: "armed", row_version: row.version });
      continue;
    }
    const same = existing.pattern === row.cron_expression
      && (existing.tz || "UTC") === row.timezone
      && existing.scheduleVersion === row.version
      && (existing.workflowHash ?? null) === (row.workflow_hash ?? null);
    plan.push(same
      ? { schedule_id: row.id, action: "unchanged", armed_version: existing.scheduleVersion, row_version: row.version }
      : { schedule_id: row.id, action: "updated", armed_version: existing.scheduleVersion, row_version: row.version });
  }
  for (const item of armed) {
    if (!item.scheduleId || known.has(item.scheduleId)) continue;
    // Only schedulers we can attribute to THIS project: the pool queue is shared.
    if (item.projectId !== projectId) continue;
    plan.push({ schedule_id: item.scheduleId, action: "orphan_removed", reason: "row no longer exists", armed_version: item.scheduleVersion });
  }
  return plan;
};

const loadProjectScheduleRows = async (projectId: string): Promise<ScheduleRow[]> => sql<ScheduleRow[]>`
    SELECT
      s.id,
      s.project_id::text AS project_id,
      s.endpoint_id::text AS endpoint_id,
      s.cron_expression,
      s.timezone,
      s.is_active,
      s.payload,
      s.scheduler_job_key,
      to_jsonb(s)->>'sync_status' AS sync_status,
      s.version,
      e.name AS endpoint_name,
      to_jsonb(e)->'workflow' AS workflow,
      to_jsonb(e)->>'workflow_hash' AS workflow_hash,
      to_jsonb(e)->>'source_hash' AS source_hash,
      to_jsonb(e)->>'compiler_version' AS compiler_version,
      to_jsonb(e)->'workflow_source' AS workflow_source,
      to_jsonb(e)->'workflow_registry_versions' AS workflow_registry_versions,
      to_jsonb(e)->'workflow_code' AS workflow_code,
      e.is_active AS endpoint_is_active
    FROM system.schedules s
    LEFT JOIN system.endpoints e ON e.id = s.endpoint_id
    WHERE s.project_id::text = ${projectId}
    ORDER BY s.created_at ASC
  `;

export interface ScheduleReconcileReport {
  project_id: string;
  dry_run: boolean;
  locked: boolean;
  total: number;
  counts: Record<ScheduleReconcileAction, number>;
  results: ScheduleReconcilePlanItem[];
  duration_ms: number;
}

const emptyCounts = (): Record<ScheduleReconcileAction, number> => ({
  armed: 0, updated: 0, disarmed: 0, orphan_removed: 0,
  unchanged: 0, unchanged_inactive: 0, skipped_newer_scheduler: 0, error: 0,
});

/**
 * Reconcile every schedule of the current project against Redis. Serialised
 * by a transaction in the project's database, including API SQL writers.
 * `dry_run` is an advisory snapshot and does not acquire mutation locks.
 */
const reconcileUnlocked = async (options: { dryRun?: boolean } = {}): Promise<ScheduleReconcileReport> => {
  assertScheduleRuntimeReady();
  const startedAt = Date.now();
  const dryRun = Boolean(options.dryRun);
  const projectId = isPoolMode() ? currentProjectId() : String(getSettings().PROJECT_ID);
  const counts = emptyCounts();

  const [rows, armedAll] = await Promise.all([loadProjectScheduleRows(projectId), listArmedSchedules()]);
  const rowIds = new Set(rows.map((row) => row.id));
  const armed = armedAll.filter((item) => item.projectId === projectId || (item.scheduleId ? rowIds.has(item.scheduleId) : false));
  const projectIsServable = rows.length ? await isProjectServable(projectId) : true;

  const desired: DesiredSchedule[] = rows.map((row) => {
    const executable = Boolean(row.endpoint_name) && Boolean(tryGetEndpointExecutableWorkflow({
      workflow: row.workflow,
      workflow_hash: row.workflow_hash,
      source_hash: row.source_hash,
      compiler_version: row.compiler_version,
      workflow_source: row.workflow_source,
      workflow_registry_versions: row.workflow_registry_versions,
      workflow_code: row.workflow_code,
    }));
    const reason = !projectIsServable ? "project_inactive"
      : !row.is_active ? "schedule_inactive"
        : row.endpoint_is_active === false ? "endpoint_inactive"
          : !executable ? "endpoint_not_executable" : undefined;
    return {
      id: row.id,
      desired: !reason,
      reason,
      cron_expression: row.cron_expression,
      timezone: row.timezone || "UTC",
      version: Number(row.version) || 0,
      workflow_hash: executable ? hashWorkflow(tryGetEndpointExecutableWorkflow(row)) : null,
    };
  });

  // A mutation pass holds SQL writer locks: its rows are authoritative even
  // after PITR/restore, where Redis may carry a numerically newer version.
  // Dry-run previews the same policy but is only an advisory snapshot. Apply
  // always re-reads under the locks; it never executes a saved dry-run plan.
  const plan = planScheduleReconciliation(projectId, desired, armed, { authoritative: true });
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const results: ScheduleReconcilePlanItem[] = [];
  for (const item of plan) {
    if (!dryRun && Date.now() - startedAt > 8000) {
      counts.error += 1;
      results.push({ schedule_id: item.schedule_id, action: "error", reason: "Reconciliation time budget exhausted; retry next sweep" });
      break;
    }
    if (dryRun || item.action === "unchanged" || item.action === "unchanged_inactive" || item.action === "skipped_newer_scheduler") {
      if (!dryRun && (item.action === "unchanged" || item.action === "unchanged_inactive")) {
        const row = rowById.get(item.schedule_id)!;
        const key = item.action === "unchanged" ? `schedule:${row.id}` : null;
        if (row.sync_status !== "synced" || row.scheduler_job_key !== key) await updateSchedulerKey(row.id, key);
      }
      counts[item.action] += 1;
      results.push(item);
      continue;
    }
    try {
      const row = rowById.get(item.schedule_id);
      if (item.action === "armed" || item.action === "updated") {
        const key = await upsertScheduleRepeatableJob({
          scheduleId: row!.id,
          cronExpression: row!.cron_expression,
          timezone: row!.timezone || "UTC",
          previousJobKey: row!.scheduler_job_key,
          payload: buildScheduledPayload(row!),
        });
        await updateSchedulerKey(row!.id, key);
      } else if (item.action === "disarmed") {
        await removeScheduleRepeatableJob({
          scheduleId: row!.id,
          projectId,
          schedulerJobKey: row!.scheduler_job_key,
          cronExpression: row!.cron_expression,
          timezone: row!.timezone,
        });
        await updateSchedulerKey(row!.id, null);
      } else if (item.action === "orphan_removed") {
        await removeScheduleRepeatableJob({ scheduleId: item.schedule_id, projectId, schedulerJobKey: `schedule:${item.schedule_id}` });
      }
      counts[item.action] += 1;
      results.push(item);
    } catch (error: any) {
      counts.error += 1;
      logger.error("[Schedules] Reconcile step failed", {
        projectId, scheduleId: item.schedule_id, action: item.action, error: error?.message || String(error),
      });
      results.push({ schedule_id: item.schedule_id, action: "error", reason: `${item.action}: ${error?.message || String(error)}` });
      // A SQL error aborts the transaction; do not report a rolled-back
      // bookkeeping update as success. Other per-item failures (e.g. an invalid
      // cron) must not starve every subsequent schedule on each sweep. Redis
      // commands have their own timeout; the loop's time budget still applies.
      if (typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)) throw error;
    }
  }
  const report: ScheduleReconcileReport = {
    project_id: projectId, dry_run: dryRun, locked: false, total: rows.length, counts, results,
    duration_ms: Date.now() - startedAt,
  };
  if (counts.armed || counts.updated || counts.disarmed || counts.orphan_removed || counts.error) {
    logger.info("[Schedules] Reconcile applied changes", { projectId, dryRun, counts, duration_ms: report.duration_ms });
  }
  return report;
};

export const reconcileProjectSchedules = async (options: { dryRun?: boolean } = {}): Promise<ScheduleReconcileReport> => {
  assertScheduleRuntimeReady();
  if (options.dryRun) return reconcileUnlocked(options);
  try {
    return await withScheduleMutation(() => reconcileUnlocked(options));
  } catch (error) {
    if (!(error instanceof ScheduleMutationBusyError)) throw error;
    return { project_id: isPoolMode() ? currentProjectId() : String(getSettings().PROJECT_ID), dry_run: false, locked: true, total: 0, counts: emptyCounts(), results: [], duration_ms: 0 };
  }
};

/** Kept for callers that expect `{ total, results }`; now a real reconciliation. */
export const syncAllActiveSchedules = async () => reconcileProjectSchedules({ dryRun: false });

export const setScheduleActiveState = async (scheduleId: string, isActive: boolean) => {
  assertScheduleRuntimeReady();
  return withScheduleMutation(async () => {
    const rows = await sql<Array<{ id: string }>>`
      UPDATE system.schedules
      SET is_active = ${isActive}, version = version + 1, updated_at = NOW()
      WHERE id = ${scheduleId}
        AND project_id::text = ${isPoolMode() ? currentProjectId() : String(getSettings().PROJECT_ID)}
      RETURNING id::text AS id
    `;

    if (!rows[0]) {
      throw new Error("Schedule no encontrada para este proyecto");
    }

    return syncScheduleUnlocked(scheduleId);
  });
};
