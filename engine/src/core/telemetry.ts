import { sql, metricsSql } from "./db";
import { redisClient } from "./redis";
import { getSettings } from "./config";
import { logger } from "./logger";
import { debugEventBus } from "./debugEventBus";

const settings = getSettings();

export interface ExecutionMetrics {
  project_id: string;
  user_id: string;
  workflow_id: string;
  status: "success" | "error" | "timeout";
  duration_ms: number;
  endpoint_name?: string;
  error_message?: string;
  trigger_source?: string;
  request_id?: string;
  /** Execution UUID — if provided AND status != success, the flush phase will
   *  attach the full debug trace from Redis as `failure_trace` on the row. */
  execution_id?: string;
  /** Which engine surface served the request:
   *  - "live"  → normal production traffic (default)
   *  - "draft" → request came through the dev-<project_id>.dypai.dev overlay
   *  Read by the orchestrator from `requestDraftModeStorage`. Workers (cron,
   *  webhook, telegram) always run against live. */
  environment?: "live" | "draft";
  metadata?: Record<string, any>;
}

/** Hard cap so a pathological trace can't bloat a single row. */
const MAX_FAILURE_TRACE_BYTES = 256 * 1024;

/**
 * Coerce a value to a valid UUID string or `null`.
 *
 * `engine_executions.user_id` and `.project_id` are UUID columns. Some auth
 * providers (better-auth uses 32-char nanoids) hand us non-UUID identifiers.
 * Without this guard a single bad row poisons the entire 8-row batch with
 * `invalid input syntax for type uuid`, the catch re-queues the batch, and
 * telemetry loops forever logging the same warning. We'd rather lose the
 * column than the whole metric — `error_message` and the `failure_trace`
 * still capture the original identifier for debugging.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toUuidOrNull = (v: unknown): string | null =>
  typeof v === "string" && UUID_RE.test(v) ? v : null;

export class Telemetry {
  private static instance: Telemetry;
  private buffer: ExecutionMetrics[] = [];
  private readonly MAX_BUFFER_SIZE = 100;
  private readonly FLUSH_INTERVAL_MS = 10000; // 10 segundos
  private flushTimer: any = null;
  private constructor() {
    this.startFlushTimer();
  }

  public static getInstance(): Telemetry {
    if (!Telemetry.instance) {
      Telemetry.instance = new Telemetry();
    }
    return Telemetry.instance;
  }

  private startFlushTimer() {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => this.flush(), this.FLUSH_INTERVAL_MS);
  }

  /**
   * Registra una ejecución de workflow.
   * Usa Redis para límites rápidos y un buffer en memoria para la DB.
   */
  public async trackExecution(metrics: ExecutionMetrics) {
    const { project_id, duration_ms, status } = metrics;
    
    // Log forzado para ver en terminal
    // console.error(`[Telemetry] [PID: ${process.pid}] 📥 Recibida métrica: Proyecto=${project_id}, Status=${status}, Duración=${duration_ms}ms`);

    // 1. Incrementar contador en Redis
    try {
      const redis = redisClient.getClient();
      if (redis) {
        const now = new Date();
        const key = `usage:${project_id}:${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, "0")}`;
        const count = await redis.incr(key);
        // Set the 90-day expiry only when the key is first created (incr → 1).
        // Re-issuing EXPIRE on every increment is a wasted Redis round trip on
        // the hot path — the TTL is already pinned for the rest of the month.
        if (count === 1) {
          await redis.expire(key, 90 * 24 * 60 * 60);
        }
      }
    } catch (error) {
      logger.warn("Telemetry: failed to increment Redis counter", error);
    }

    // 2. Añadir al buffer para inserción en lote en la DB
    if (settings.USAGE_TRACKING_ENABLED) {
      this.buffer.push(metrics);
      
      // Si el buffer está lleno, forzar vaciado inmediato
      if (this.buffer.length >= this.MAX_BUFFER_SIZE) {
        this.flush();
      }
    }
  }

  /**
   * Vacía el buffer de métricas en la base de datos.
   */
  private async flush() {
    if (this.buffer.length === 0) return;

    const batch = [...this.buffer];
    this.buffer = [];

    try {
      // For failed executions, attach the full debug trace from Redis so the
      // MCP/dashboard can replay the workflow step-by-step weeks later.
      // Done in parallel here (NOT in trackExecution) so the engine's hot
      // path stays sync — this runs in a background interval anyway.
      const failureTraces = await Promise.all(
        batch.map(m =>
          m.execution_id && m.status !== "success"
            ? this.fetchFailureTrace(m.execution_id, m.status)
            : Promise.resolve(null)
        )
      );

      const values = batch.map((m, i) => [
        new Date(),
        toUuidOrNull(m.user_id),
        toUuidOrNull(m.workflow_id) ?? '00000000-0000-0000-0000-000000000000',
        m.status,
        m.duration_ms,
        toUuidOrNull(m.project_id) ?? '00000000-0000-0000-0000-000000000000',
        m.endpoint_name || null,
        m.error_message || null,
        m.trigger_source || 'api',
        m.request_id || null,
        m.metadata ? JSON.stringify(m.metadata) : null,
        failureTraces[i] ? JSON.stringify(failureTraces[i]) : null,
        m.environment || null,
      ]);

      await metricsSql`
        INSERT INTO public.engine_executions 
          (time, user_id, workflow_id, status, duration_ms, project_id, endpoint_name, error_message, trigger_source, request_id, metadata, failure_trace, environment)
        VALUES ${metricsSql(values as any)}
      `;
    } catch (error: any) {
      const msg = error?.message || String(error);
      const code = error?.code as string | undefined;

      // Permanent data errors (bad UUID, type mismatch, constraint violations)
      // will fail forever — re-queueing them creates an infinite loop. Drop
      // the batch and surface clearly so we can fix the source. Class 22 =
      // data exception, 23 = integrity constraint violation.
      const isPermanent = code && (code.startsWith("22") || code.startsWith("23"));
      if (isPermanent) {
        logger.error(
          `[Telemetry] Dropping ${batch.length} metrics due to permanent error ${code}: ${msg}`
        );
        return;
      }

      logger.warn(`[Telemetry] Failed to flush ${batch.length} metrics: ${msg}`);

      // Transient error (network, connection): re-queue capped at 1000.
      if (this.buffer.length < 1000) {
        this.buffer.unshift(...batch);
      }
    }
  }

  /**
   * Reads the debug trace for a failed execution from Redis and shapes it
   * for storage in `engine_executions.failure_trace`.
   *
   * - Returns `null` on any error (we never want trace fetching to break
   *   metric persistence).
   * - Truncates events from the OLDEST end if the serialized payload would
   *   exceed `MAX_FAILURE_TRACE_BYTES` — the tail (where the actual error
   *   lives) is always preserved.
   */
  private async fetchFailureTrace(
    executionId: string,
    status: ExecutionMetrics["status"]
  ): Promise<Record<string, any> | null> {
    try {
      const events = await debugEventBus.getEvents(executionId);
      if (!events || events.length === 0) return null;

      let trimmed = events;
      let serialized = JSON.stringify({ status, events: trimmed });
      while (
        serialized.length > MAX_FAILURE_TRACE_BYTES &&
        trimmed.length > 1
      ) {
        // Drop oldest events first; the failure context is at the tail.
        trimmed = trimmed.slice(Math.ceil(trimmed.length / 4));
        serialized = JSON.stringify({
          status,
          events: trimmed,
          truncated: true,
          original_event_count: events.length,
        });
      }

      return JSON.parse(serialized);
    } catch (error) {
      logger.warn(
        `[Telemetry] Failed to fetch failure trace for ${executionId}`,
        error
      );
      return null;
    }
  }

  /**
   * Obtiene el uso mensual actual desde la base de datos de métricas.
   */
  public async getMonthlyUsage(project_id: string): Promise<number> {
    try {
      const result = await metricsSql`
        SELECT count(*) as count 
        FROM engine_executions 
        WHERE (project_id = ${project_id} OR app_id = ${project_id})
        AND time >= date_trunc('month', CURRENT_DATE)
      `;
      return result[0]?.count ? parseInt(result[0].count) : 0;
    } catch (error) {
      logger.error("Telemetry: failed to query monthly usage", error);
      return 0;
    }
  }

  /**
   * Asegura que se guarden las métricas pendientes antes de cerrar.
   */
  public async shutdown() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
    }
    await this.flush();
  }
}

export const telemetry = Telemetry.getInstance();
export default telemetry;
