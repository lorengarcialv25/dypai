import type { SqlFailureKind } from "./sql-admission";

const FAILURE_KINDS: SqlFailureKind[] = ["acquire_timeout", "queue_full", "pool_capacity", "cancelled", "pool_closed", "operation"];
export const ACQUIRE_BUCKETS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30, Infinity];
export const SCHEDULE_DELAY_BUCKETS = [0.1, 1, 5, 10, 30, 60, 300, 900, 3600, Infinity];
const histogram = () => ({ sum: 0, count: 0, buckets: ACQUIRE_BUCKETS.map(() => 0) });
const http = () => ({ started: 0, active: 0, responses: [0, 0, 0, 0, 0] });
export type SqlMetricsBucket = {
  labels: string;
  acquire: { admitted: ReturnType<typeof histogram>; failed: ReturnType<typeof histogram> };
  http: { live: ReturnType<typeof http>; draft: ReturnType<typeof http> };
  scheduleDelay: ReturnType<typeof histogram>;
  scheduleDueUnknown: number;
  schedules: { attempted: number; admitted: number; skipped: number; failed: number };
  errors: Record<SqlFailureKind, number>;
};
type SqlMetricsSource = { admission: { active: number; waiting: number }; metrics: SqlMetricsBucket };

// ProjectConfig IDs only. Bound label bytes as well as series count; never emit
// SQL, URLs, credentials, error messages, request headers, or user identities.
function identity(value: string | undefined): string {
  return value && /^[a-zA-Z0-9_-]{1,128}$/.test(value) && !value.startsWith("__") ? value : "__unknown__";
}
function bucket(projectId: string, organizationId: string): SqlMetricsBucket {
  return {
    acquire: { admitted: histogram(), failed: histogram() },
    http: { live: http(), draft: http() },
    scheduleDelay: histogram(), scheduleDueUnknown: 0,
    schedules: { attempted: 0, admitted: 0, skipped: 0, failed: 0 },
    labels: `project_id="${projectId}",organization_id="${organizationId}"`,
    errors: Object.fromEntries(FAILURE_KINDS.map(kind => [kind, 0])) as Record<SqlFailureKind, number>,
  };
}

/** Fixed process-lifetime identity budget. Never evict counter series: pool
 * eviction/recreation must not reset counters between scrapes. Excess identities
 * share one overflow bucket, including their gauges. */
export class SqlMetrics {
  private readonly identities = new Map<string, SqlMetricsBucket>();
  private readonly overflow = bucket("__overflow__", "__overflow__");
  constructor(private readonly maxIdentities = 1000) {}

  forProject(projectId: string, organizationId?: string): SqlMetricsBucket {
    const project = identity(projectId), org = identity(organizationId);
    const key = `${project}:${org}`;
    const existing = this.identities.get(key);
    if (existing) return existing;
    if (this.identities.size >= this.maxIdentities) return this.overflow;
    const entry = bucket(project, org); this.identities.set(key, entry); return entry;
  }

  observeAcquire(entry: SqlMetricsBucket, seconds: number, outcome: "admitted" | "failed") {
    const h = entry.acquire[outcome]; h.count++; h.sum += seconds;
    ACQUIRE_BUCKETS.forEach((bound, i) => { if (seconds <= bound) h.buckets[i]++; });
  }

  observeScheduleArrival(entry: SqlMetricsBucket, scheduleId: string, jobId?: string | null, nowMs = Date.now()) {
    const prefix = `repeat:schedule:${scheduleId}:`, suffix = jobId?.startsWith(prefix) ? jobId.slice(prefix.length) : "";
    if (!/^\d{13}$/.test(suffix) || Number(suffix) > nowMs) { entry.scheduleDueUnknown++; return; }
    const seconds = (nowMs - Number(suffix)) / 1000, h = entry.scheduleDelay;
    h.sum += seconds; h.count++;
    SCHEDULE_DELAY_BUCKETS.forEach((bound, i) => { if (seconds <= bound) h.buckets[i]++; });
  }

  render(sources: Iterable<SqlMetricsSource>): string {
    const gauges = new Map<SqlMetricsBucket, { active: number; waiting: number }>();
    for (const source of sources) {
      const current = gauges.get(source.metrics) ?? { active: 0, waiting: 0 };
      current.active += source.admission.active; current.waiting += source.admission.waiting;
      gauges.set(source.metrics, current);
    }
    const entries = [...this.identities.values(), this.overflow];
    const lines: string[] = [
      "# HELP dypai_engine_metrics_snapshot_timestamp_seconds Unix timestamp of this metrics snapshot.",
      "# TYPE dypai_engine_metrics_snapshot_timestamp_seconds gauge",
      `dypai_engine_metrics_snapshot_timestamp_seconds ${Date.now() / 1000}`,
    ];
    for (const [suffix, field, help] of [
      ["active_operations", "active", "SQL admission slots held; not physical PostgreSQL connections."],
      ["waiting_operations", "waiting", "Operations waiting for SQL admission."],
    ] as const) {
      const name = `dypai_engine_sql_${suffix}`;
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      for (const entry of entries) lines.push(`${name}{${entry.labels}} ${gauges.get(entry)?.[field] ?? 0}`);
    }
    const name = "dypai_engine_sql_errors_total";
    lines.push(`# HELP ${name} Failed SQL admission attempts or admitted operation scopes by bounded kind.`, `# TYPE ${name} counter`);
    for (const entry of entries) for (const kind of FAILURE_KINDS)
      lines.push(`${name}{${entry.labels},kind="${kind}"} ${entry.errors[kind]}`);
    const acquire = "dypai_engine_sql_acquire_seconds";
    lines.push(`# HELP ${acquire} Time to admission or rejection; excludes postgres.js and PgBouncer waits.`, `# TYPE ${acquire} histogram`);
    for (const entry of entries) for (const outcome of ["admitted", "failed"] as const) {
      const h = entry.acquire[outcome], labels = `${entry.labels},outcome="${outcome}"`;
      ACQUIRE_BUCKETS.forEach((bound, i) => lines.push(`${acquire}_bucket{${labels},le="${bound === Infinity ? "+Inf" : bound}"} ${h.buckets[i]}`));
      lines.push(`${acquire}_sum{${labels}} ${h.sum}`, `${acquire}_count{${labels}} ${h.count}`);
    }
    for (const [suffix, field, type] of [["http_requests_total", "started", "counter"], ["http_inflight", "active", "gauge"]] as const) {
      const name = `dypai_engine_${suffix}`;
      lines.push(`# HELP ${name} HTTP demand after authoritative project resolution, before existing gates.`, `# TYPE ${name} ${type}`);
      for (const entry of entries) for (const environment of ["live", "draft"] as const)
        lines.push(`${name}{${entry.labels},environment="${environment}"} ${entry.http[environment][field]}`);
    }
    lines.push("# TYPE dypai_engine_http_responses_total counter");
    for (const entry of entries) for (const environment of ["live", "draft"] as const)
      entry.http[environment].responses.forEach((value, i) => lines.push(`dypai_engine_http_responses_total{${entry.labels},environment="${environment}",status_class="${i + 1}xx"} ${value}`));
    lines.push("# TYPE dypai_engine_schedule_runs_total counter");
    for (const entry of entries) for (const outcome of ["attempted", "admitted", "skipped", "failed"] as const)
      lines.push(`dypai_engine_schedule_runs_total{${entry.labels},outcome="${outcome}"} ${entry.schedules[outcome]}`);
    const delay = "dypai_engine_schedule_due_delay_seconds";
    lines.push(`# HELP ${delay} BullMQ due-to-consumer latency; unknown due times excluded.`, `# TYPE ${delay} histogram`, "# TYPE dypai_engine_schedule_due_unknown_total counter");
    for (const entry of entries) {
      const h = entry.scheduleDelay;
      SCHEDULE_DELAY_BUCKETS.forEach((bound, i) => lines.push(`${delay}_bucket{${entry.labels},le="${bound === Infinity ? "+Inf" : bound}"} ${h.buckets[i]}`));
      lines.push(`${delay}_sum{${entry.labels}} ${h.sum}`, `${delay}_count{${entry.labels}} ${h.count}`, `dypai_engine_schedule_due_unknown_total{${entry.labels}} ${entry.scheduleDueUnknown}`);
    }
    return lines.join("\n") + "\n";
  }
}

export const projectDemandMetrics = new SqlMetrics();
