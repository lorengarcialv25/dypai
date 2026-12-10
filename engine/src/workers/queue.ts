import { Queue, Worker, QueueEvents, Job } from "bullmq";
import Redis from "ioredis";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";
import { buildRedisConnection } from "../core/redis-connection";
import type { WorkerPayload } from "./protocol";

const settings = getSettings();

import { currentProjectId } from "../core/current-project";

// Queue name: in pool mode uses "pool" (shared queue), in dedicated uses PROJECT_ID
export const QUEUE_NAME = `dypai-workflows-${settings.PROJECT_ID}`;

// Dynamic queue name — for future per-project queues
export function getQueueName(): string {
  return `dypai-workflows-${currentProjectId()}`;
}

// Conexión Redis para BullMQ. Usa Sentinel si REDIS_SENTINELS está seteado
// (prod HA), si no parsea REDIS_URL directo (dev/local).
const getRedisConnection = () => {
  if (!settings.REDIS_URL && !settings.REDIS_SENTINELS) {
    throw new Error("REDIS_URL or REDIS_SENTINELS is required for distributed worker mode");
  }
  return buildRedisConnection({
    // BullMQ requiere null para no fallar en reconexiones.
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
};

// Cola de jobs (usada por el main process)
let queue: Queue<WorkerPayload> | null = null;
let queueEvents: QueueEvents | null = null;

export const getQueue = (): Queue<WorkerPayload> => {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, {
      connection: getRedisConnection(),
      defaultJobOptions: {
        // Keep a short tail of finished jobs (NOT immediate removal). With
        // `removeOnComplete: true`, a job could be deleted between completion and
        // the synchronous `waitUntilFinished()` read, surfacing spurious
        // "Job lost / Missing key" errors under load. Time+count bounded so
        // Redis stays clean; the real logs still live in the engine.
        removeOnComplete: { age: 60, count: 1000 },
        removeOnFail: { age: 300, count: 1000 },
        attempts: 1,                        // Sin reintentos (fail-fast)
      },
    });

    queue.on("error", (err) => {
      logger.error("[BullMQ Queue] Error:", err);
    });

    logger.info(`[BullMQ Queue] Initialized: ${QUEUE_NAME}`);
  }
  return queue;
};

// Scheduler control commands must fail promptly, never replay offline after
// the database transaction protecting their definition has ended.
let schedulerQueue: Queue<WorkerPayload> | null = null;
let schedulerRedis: Redis | null = null;
const getSchedulerQueue = async () => {
  if (!schedulerQueue) {
    schedulerRedis = new Redis(buildRedisConnection({
      maxRetriesPerRequest: 1, enableOfflineQueue: false, autoResendUnfulfilledCommands: false,
      connectTimeout: 2000, commandTimeout: 2000,
    }));
    schedulerQueue = new Queue(QUEUE_NAME, { connection: schedulerRedis });
    schedulerQueue.on("error", (error) => logger.warn("[Schedules] Redis control connection error", error.message));
  }
  const candidate = schedulerQueue;
  const connection = schedulerRedis!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // maxRetriesPerRequest does not bound BullMQ's initial ready wait.
    await Promise.race([
      candidate.waitUntilReady(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Scheduler Redis connection timeout")), 2000); }),
    ]);
    return candidate;
  } catch (error) {
    if (schedulerQueue === candidate) { schedulerQueue = null; schedulerRedis = null; }
    // Queue.disconnect itself waits for initialization. Own the actual client
    // so a never-ready connection can be stopped synchronously.
    connection.disconnect();
    await candidate.close().catch(() => {});
    throw error;
  } finally { if (timer) clearTimeout(timer); }
};

export const getQueueEvents = (): QueueEvents => {
  if (!queueEvents) {
    queueEvents = new QueueEvents(QUEUE_NAME, {
      connection: getRedisConnection(),
    });

    queueEvents.on("error", (err) => {
      logger.error("[BullMQ QueueEvents] Error:", err.message);
    });

    logger.info("[BullMQ QueueEvents] Initialized");
  }
  return queueEvents;
};

// Tipos para job data y resultado
export interface JobData extends WorkerPayload {
  // WorkerPayload ya tiene todo lo necesario
}

export interface JobResult {
  success: boolean;
  result?: any;
  error?: string;
  /** Structured failure reason (DYP-266): `expect_failed` when `.expect(...)` did not hold. */
  reasonCode?: string;
  /** `{ expect_result }` for expectation failures; redacted and bounded. */
  errorDetail?: Record<string, unknown>;
  durationMs: number;
}

export interface ScheduleRepeatableInput {
  scheduleId: string;
  cronExpression: string;
  timezone?: string;
  previousJobKey?: string | null;
  payload: WorkerPayload;
}

// Añadir job a la cola
// NOTA: No usamos prioridad para que jobs vayan a lista :wait (FIFO)
// Esto permite que KEDA monitoree la cola fácilmente con listName
export const addJob = async (
  payload: WorkerPayload,
  options?: { priority?: number }
): Promise<Job<WorkerPayload>> => {
  const q = getQueue();

  // Sin prioridad = jobs van a :wait (lista FIFO)
  // KEDA puede monitorear listas con listName/listLength
  const job = await q.add("workflow", payload, {
    ...options,
  });

  logger.debug(`[BullMQ] Job added: ${job.id}`, {
    endpointName: payload.endpointName,
  });

  return job;
};

export const upsertScheduleRepeatableJob = async (
  input: ScheduleRepeatableInput
): Promise<string> => {
  const q = await getSchedulerQueue() as any;
  const timezone = input.timezone || "UTC";
  const schedulerId = `schedule:${input.scheduleId}`;
  const existing = await q.getJobScheduler(schedulerId);
  // BullMQ synthesizes a legacy-looking object for a missing colon-containing
  // ID. Its key/name alone are not evidence that a scheduler exists.
  const exists = existing?.next != null || existing?.template != null || existing?.iterationCount != null;
  if (exists && existing.template?.data?.projectId !== input.payload.projectId) {
    throw new Error("Cannot replace a scheduler owned by another or unknown project");
  }
  if (input.previousJobKey?.startsWith("schedule:") && input.previousJobKey !== schedulerId) {
    throw new Error("Invalid previous scheduler identity");
  }

  // Limpiar registro anterior si lo conocemos para evitar duplicados al editar cron.
  // Con BullMQ >= 5 la clave moderna ES el schedulerId y upsertJobScheduler
  // reemplaza en sitio: borrar primero abre una ventana sin scheduler y borra
  // el job diferido (medido en DYP-411). Solo se borra una clave DISTINTA
  // (formato legacy `repeat:...`).
  if (input.previousJobKey && input.previousJobKey !== schedulerId && typeof q.removeRepeatableByKey === "function") {
    await q.removeRepeatableByKey(input.previousJobKey);
  }

  // BullMQ >= 5
  if (typeof q.upsertJobScheduler === "function") {
    await q.upsertJobScheduler(
      schedulerId,
      {
        pattern: input.cronExpression,
        tz: timezone,
      },
      {
        name: "workflow",
        data: input.payload,
        opts: {
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 1000 },
          attempts: 1,
        },
      }
    );

    logger.info("[BullMQ] Schedule upserted with JobScheduler", {
      scheduleId: input.scheduleId,
      cronExpression: input.cronExpression,
      timezone,
    });
    return schedulerId;
  }

  // Compatibilidad BullMQ anterior (repeat en add)
  const job = await q.add("workflow", input.payload, {
    jobId: schedulerId,
    repeat: {
      pattern: input.cronExpression,
      tz: timezone,
    },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 1000 },
    attempts: 1,
  });

  const repeatJobKey = (job as any).repeatJobKey || schedulerId;
  logger.info("[BullMQ] Schedule upserted with repeatable job", {
    scheduleId: input.scheduleId,
    repeatJobKey,
    cronExpression: input.cronExpression,
    timezone,
  });
  return repeatJobKey;
};

export const removeScheduleRepeatableJob = async (params: {
  scheduleId: string;
  projectId: string;
  schedulerJobKey?: string | null;
  cronExpression?: string | null;
  timezone?: string | null;
}) => {
  const q = await getSchedulerQueue();
  const schedulerId = `schedule:${params.scheduleId}`;
  const existing = await q.getJobScheduler(schedulerId);
  const exists = existing?.next != null || existing?.template != null || existing?.iterationCount != null;
  if (exists && (existing?.template?.data as WorkerPayload | undefined)?.projectId !== params.projectId) {
    throw new Error("Cannot remove a scheduler owned by another or unknown project");
  }
  if (params.schedulerJobKey?.startsWith("schedule:") && params.schedulerJobKey !== schedulerId) {
    throw new Error("Invalid scheduler identity");
  }
  // false means already absent, which is idempotent success. Network/script
  // errors MUST propagate; they must not be mistaken for successful removal.
  const removed = await q.removeJobScheduler(schedulerId);
  if (params.schedulerJobKey && params.schedulerJobKey !== schedulerId) {
    await q.removeRepeatableByKey(params.schedulerJobKey);
  }
  return removed;
};

/** Snapshot of one armed BullMQ job scheduler, as far as reconciliation cares. */
export interface ArmedScheduleSnapshot {
  key: string;
  scheduleId: string | null;
  pattern: string | null;
  tz: string | null;
  next: number | null;
  projectId: string | null;
  scheduleVersion: number | null;
  workflowHash: string | null;
}

/**
 * Every `schedule:<id>` job scheduler currently armed in Redis (all projects:
 * the pool shares one queue). The template carries the WorkerPayload, whose
 * `projectId` and `__trigger__` markers let the reconciler scope and compare.
 */
export const listArmedSchedules = async (): Promise<ArmedScheduleSnapshot[]> => {
  const q = await getSchedulerQueue() as any;
  if (typeof q.getJobSchedulers !== "function") throw new Error("BullMQ JobScheduler inventory unavailable");
  const schedulers: any[] = await q.getJobSchedulers(0, -1, true);
  return schedulers
    .filter((item) => typeof item?.key === "string" && item.key.startsWith("schedule:"))
    .map((item) => {
      const data = item?.template?.data ?? null;
      const trigger = data?.data?.__trigger__ ?? null;
      const version = Number(trigger?.schedule_version);
      return {
        key: item.key,
        scheduleId: item.key.slice("schedule:".length) || null,
        pattern: item.pattern ?? null,
        tz: item.tz ?? null,
        next: Number.isFinite(item.next) ? item.next : null,
        projectId: typeof data?.projectId === "string" ? data.projectId : null,
        scheduleVersion: Number.isFinite(version) ? version : null,
        workflowHash: typeof trigger?.workflow_hash === "string" ? trigger.workflow_hash : null,
      };
    });
};

// Esperar resultado de un job (para respuestas síncronas)
export const waitForJob = async (
  job: Job<WorkerPayload>,
  timeoutMs: number = settings.JOB_TIMEOUT_MS
): Promise<JobResult> => {
  const events = getQueueEvents();

  try {
    const result = await job.waitUntilFinished(events, timeoutMs);
    return result as JobResult;
  } catch (error: any) {
    const msg = error.message || "";
    // Job falló en el worker
    if (msg.includes("failed")) {
      return { success: false, error: msg, durationMs: 0 };
    }
    // Redis perdió la key del job (desconexión momentánea)
    if (msg.includes("Missing key") || msg.includes("ECONNRE")) {
      logger.error(`[BullMQ] Job ${job.id} lost due to Redis error: ${msg}`);
      return { success: false, error: "Job lost: Redis connection interrupted. Please retry.", durationMs: 0 };
    }
    throw error;
  }
};

// Crear worker processor (usado por worker-entry.ts)
export const createWorkerProcessor = (
  processor: (job: Job<WorkerPayload>) => Promise<JobResult>,
  concurrency: number = settings.WORKER_CONCURRENCY
): Worker<WorkerPayload, JobResult> => {
  const worker = new Worker<WorkerPayload, JobResult>(
    QUEUE_NAME,
    processor,
    {
      connection: getRedisConnection(),
      concurrency,
      // Configuración de limpieza
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 1000 },
    }
  );

  worker.on("completed", (job) => {
    logger.debug(`[BullMQ Worker] Job completed: ${job.id}`);
  });

  worker.on("failed", (job, err) => {
    logger.error(`[BullMQ Worker] Job failed: ${job?.id}`, err);
  });

  worker.on("error", (err) => {
    logger.error("[BullMQ Worker] Error:", err);
  });

  logger.info(`[BullMQ Worker] Started with concurrency: ${concurrency}`);

  return worker;
};

// Obtener estadísticas de la cola
export const getQueueStats = async () => {
  const q = getQueue();
  const [waiting, active, completed, failed, delayed] = await Promise.all([
    q.getWaitingCount(),
    q.getActiveCount(),
    q.getCompletedCount(),
    q.getFailedCount(),
    q.getDelayedCount(),
  ]);

  return {
    queueName: QUEUE_NAME,
    waiting,
    active,
    completed,
    failed,
    delayed,
    total: waiting + active,
  };
};

// Limpiar la cola (para testing/admin)
export const cleanQueue = async () => {
  const q = getQueue();
  await q.obliterate({ force: true });
  logger.info("[BullMQ] Queue cleaned");
};

// Cerrar conexiones (graceful shutdown)
export const closeQueue = async () => {
  if (schedulerQueue) {
    await schedulerQueue.close();
    schedulerQueue = null;
  }
  schedulerRedis?.disconnect();
  schedulerRedis = null;
  if (queue) {
    await queue.close();
    queue = null;
  }
  if (queueEvents) {
    await queueEvents.close();
    queueEvents = null;
  }
  logger.info("[BullMQ] Connections closed");
};
