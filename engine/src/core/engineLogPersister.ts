/**
 * engineLogPersister — Buffered batch writer for warn/error user-facing logs.
 *
 * Mirrors the design of `Telemetry`: singleton with a 10s flush timer + size
 * cap, INSERTing into `metrics-db.engine_logs` (a TimescaleDB hypertable).
 *
 * - `info` and `debug` logs are NEVER persisted (too noisy). They stay in pod
 *   stdout, where they're available via `kubectl logs` while the pod lives.
 * - Only `warn` and `error` flow through here.
 * - All persistence happens off the request hot path. Failure to flush
 *   re-queues the batch (capped at 2000 to avoid memory leaks).
 */

import { metricsSql } from "./db";
import { getSettings } from "./config";
import { logger } from "./logger";

const settings = getSettings();

/** Same UUID guard as `telemetry.ts` — `engine_logs.project_id` and
 *  `.execution_id` / `.request_id` are UUID columns; non-UUID values would
 *  poison the whole batch. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toUuidOrNull = (v: unknown): string | null =>
  typeof v === "string" && UUID_RE.test(v) ? v : null;

export interface PersistableUserLog {
  time: Date;
  project_id: string;
  execution_id: string | null;
  request_id: string | null;
  endpoint_name: string | null;
  level: "warn" | "error";
  cat: string;
  msg: string;
  meta: Record<string, any> | null;
  /** "live" | "draft" — set by userLog.ts from requestDraftModeStorage. */
  environment: "live" | "draft" | null;
}

class EngineLogPersister {
  private static instance: EngineLogPersister;

  private buffer: PersistableUserLog[] = [];
  private readonly MAX_BUFFER_SIZE = 200;
  private readonly MAX_REQUEUE_BUFFER = 2000;
  private readonly FLUSH_INTERVAL_MS = 10000;
  private flushTimer: any = null;

  private constructor() {
    this.startFlushTimer();
  }

  public static getInstance(): EngineLogPersister {
    if (!EngineLogPersister.instance) {
      EngineLogPersister.instance = new EngineLogPersister();
    }
    return EngineLogPersister.instance;
  }

  private startFlushTimer() {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => this.flush(), this.FLUSH_INTERVAL_MS);
  }

  /**
   * Synchronous: enqueues a log line for batched persistence. Never throws.
   */
  public enqueue(entry: PersistableUserLog) {
    if (!settings.USAGE_TRACKING_ENABLED) return;

    // Multi-tenant safety: only persist logs that belong to a real project.
    // Anonymous / local-dev logs are kept in stdout only.
    if (
      !entry.project_id ||
      entry.project_id === "local_dev" ||
      entry.project_id === "anonymous"
    ) {
      return;
    }

    this.buffer.push(entry);

    if (this.buffer.length >= this.MAX_BUFFER_SIZE) {
      void this.flush();
    }
  }

  private async flush() {
    if (this.buffer.length === 0) return;

    const batch = [...this.buffer];
    this.buffer = [];

    try {
      const values = batch.map(l => [
        l.time,
        toUuidOrNull(l.project_id),
        toUuidOrNull(l.execution_id),
        toUuidOrNull(l.request_id),
        l.endpoint_name,
        l.level,
        l.cat,
        l.msg,
        l.meta ? metricsSql.json(l.meta) : null,
        l.environment,
      ]);

      await metricsSql`
        INSERT INTO public.engine_logs
          (time, project_id, execution_id, request_id, endpoint_name, level, cat, msg, meta, environment)
        VALUES ${metricsSql(values as any)}
      `;
    } catch (error: any) {
      const msg = error?.message || String(error);
      const code = error?.code as string | undefined;

      // Permanent data errors (class 22 / 23) would loop forever — drop.
      const isPermanent = code && (code.startsWith("22") || code.startsWith("23"));
      if (isPermanent) {
        logger.error(
          `[EngineLogPersister] Dropping ${batch.length} logs due to permanent error ${code}: ${msg}`
        );
        return;
      }

      logger.warn(`[EngineLogPersister] Failed to flush ${batch.length} logs: ${msg}`);

      // Transient error: re-queue for next tick, capped to avoid memory
      // blow-up if metrics-db is down for a long time.
      if (this.buffer.length < this.MAX_REQUEUE_BUFFER) {
        this.buffer.unshift(...batch);
      }
    }
  }

  public async shutdown() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
  }
}

export const engineLogPersister = EngineLogPersister.getInstance();
export default engineLogPersister;
