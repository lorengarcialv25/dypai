/**
 * Worker Entry Point - Proceso separado que consume jobs de BullMQ/Redis
 *
 * Ejecutar con: bun run src/workers/worker-entry.ts
 *
 * Este proceso:
 * 1. Se conecta a Redis y consume jobs de la cola
 * 2. Ejecuta workflows completos
 * 3. Se auto-recicla después de N jobs o si supera límite de memoria
 * 4. Libera 100% de memoria cuando muere (el OS la recupera)
 */

import { Job, Worker } from "bullmq";
import { orchestrator } from "../workflow/orchestrator";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";
import { QUEUE_NAME, type JobResult } from "./queue";
import type { WorkerPayload } from "./protocol";
import { startScheduleRunIfNeeded, finishScheduleRun, withWorkerRuntime } from "./runtime";
import { describeRunFailure } from "../workflow/expectations";
import { JobCancelledError, classifyJobFailure, describeJobFailure } from "./run-failure";
import {
  cancelJob,
  completeJob,
  failJob,
  isJobCancellationRequested,
  markJobRunning,
  touchJobHeartbeat,
} from "./jobStore";

const settings = getSettings();
const JOB_HEARTBEAT_INTERVAL_MS = Math.min(5000, Math.max(1000, Math.floor(settings.JOB_TIMEOUT_MS / 10)));

// Evita que todos los workers se reciclen al mismo tiempo
const MAX_JOBS_JITTER_RATIO = 0.2;
const maxJobsTarget =
  settings.WORKER_MAX_JOBS > 0
    ? Math.max(
        1,
        Math.round(
          settings.WORKER_MAX_JOBS *
            (1 - MAX_JOBS_JITTER_RATIO + Math.random() * 2 * MAX_JOBS_JITTER_RATIO)
        )
      )
    : 0;

// Contadores para auto-reciclaje
let jobsProcessed = 0;
let isShuttingDown = false;
let recycleRequested = false;

// Detectar si corremos bajo worker-master.ts (IPC disponible)
const hasMaster = typeof process.send === "function";

// Conexión Redis con reconexión automática
const getRedisConnection = () => {
  if (!settings.REDIS_URL) {
    throw new Error("REDIS_URL is required for worker process");
  }

  const url = new URL(settings.REDIS_URL);
  return {
    host: url.hostname,
    port: parseInt(url.port) || 6379,
    password: url.password || undefined,
    username: url.username || undefined,
    ...(url.protocol === "rediss:" && { tls: {} }),
    // Reconexión: backoff exponencial hasta 5s
    maxRetriesPerRequest: null,  // BullMQ requiere null para no fallar en reconexiones
    retryStrategy: (times: number) => Math.min(times * 200, 5000),
    enableReadyCheck: false,
    reconnectOnError: (err: Error) => {
      const targetErrors = ["READONLY", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"];
      return targetErrors.some((e) => err.message.includes(e));
    },
  };
};

// Procesar un job
const processJob = async (job: Job<WorkerPayload>): Promise<JobResult> => {
  const startTime = Date.now();
  const { projectId } = job.data;

  // Validación de seguridad: en dedicated mode, el job debe pertenecer a este proyecto
  // En pool mode (PROJECT_ID=pool), se acepta cualquier proyecto
  if (settings.PROJECT_ID !== "pool" && projectId !== settings.PROJECT_ID) {
    logger.error(`[Worker] Security: Job projectId mismatch`, {
      jobProjectId: projectId,
      workerProjectId: settings.PROJECT_ID,
      jobId: job.id,
    });
    if (job.id) {
      await failJob(String(job.id), "Project ID mismatch - unauthorized job");
    }
    return {
      success: false,
      error: "Project ID mismatch - unauthorized job",
      durationMs: Date.now() - startTime,
    };
  }

  try {
    return await withWorkerRuntime(job.data, async (payload) => {
      const { workflow, data, identity, projectId, workflowId, endpointName, executionOptions } = payload;
      const workerJobId = String(job.id);
      let effectiveExecutionId = identity?.execution_id || payload.executionId || crypto.randomUUID();
      const effectiveIdentity = {
        ...(identity || {}),
        execution_id: effectiveExecutionId,
      };
      const abortController = new AbortController();

      logger.info(`[Worker] Processing job ${job.id}`, { endpointName, workflowId });

      try {
        if (await isJobCancellationRequested(workerJobId)) {
          await cancelJob(workerJobId, "Job cancelled");
          throw new JobCancelledError();
        }

        await markJobRunning(workerJobId, {
          executionId: effectiveExecutionId,
          workerMode: "distributed",
          workerPid: process.pid,
        });
        await touchJobHeartbeat(workerJobId);

        const heartbeatTimer = setInterval(() => {
          void touchJobHeartbeat(workerJobId);
          void isJobCancellationRequested(workerJobId)
            .then((cancelRequested) => {
              if (cancelRequested && !abortController.signal.aborted) {
                abortController.abort(new JobCancelledError());
              }
            })
            .catch((error) => logger.warn("[Worker] Failed to poll job cancellation", error));
        }, JOB_HEARTBEAT_INTERVAL_MS);

        try {
          const scheduleRun = await startScheduleRunIfNeeded(payload, job.id ?? null);
          if (scheduleRun.skipResult) {
            await completeJob(workerJobId, scheduleRun.skipResult);
            return { success: true, result: scheduleRun.skipResult, durationMs: Date.now() - startTime };
          }
          if (scheduleRun.scheduleRunId) {
            effectiveExecutionId = scheduleRun.scheduleRunId;
            effectiveIdentity.execution_id = effectiveExecutionId;
            await markJobRunning(workerJobId, { executionId: effectiveExecutionId, workerMode: "distributed", workerPid: process.pid });
          }

          try {
            const result = await orchestrator.executeWorkflow(
              workflow,
              data,
              effectiveIdentity,
              projectId,
              workflowId,
              {
                ...executionOptions,
                abortSignal: abortController.signal,
              }
            );

            const durationMs = Date.now() - startTime;
            jobsProcessed++;

            logger.info(`[Worker] Job ${job.id} completed in ${durationMs}ms`, {
              endpointName,
              jobsProcessed,
            });

            await completeJob(workerJobId, result);

            await finishScheduleRun(scheduleRun, "success");

            // Verificar si debemos reciclar (por max_jobs o max_rss)
            checkRecycle();

            return {
              success: true,
              result,
              durationMs,
            };
          } catch (error: any) {
            const durationMs = Date.now() - startTime;
            jobsProcessed++;
            const message = error.message || "Unknown error";
            // Motivo estructurado (DYP-266): viaja con el job y con la fila.
            const runFailure = describeRunFailure(error);
            const jobFailure = describeJobFailure(error);

            logger.error(`[Worker] Job ${job.id} failed`, {
              error: message,
              endpointName,
              durationMs,
              ...(runFailure.reason_code ? { reason_code: runFailure.reason_code } : {}),
            });

            // Typed first (DYP-266): an expectation whose id or message says
            // "cancelled" or "timeout" is still a plain failed job.
            const status = classifyJobFailure(error);
            if (status === "cancelled") {
              await cancelJob(workerJobId, message);
            } else {
              await failJob(workerJobId, message, status, jobFailure);
            }

            await finishScheduleRun(scheduleRun, "failed", message, runFailure);

            // Verificar si debemos reciclar (por max_jobs o max_rss)
            checkRecycle();

            return {
              success: false,
              error: message,
              ...jobFailure,
              durationMs,
            };
          }
        } finally {
          clearInterval(heartbeatTimer);
        }
      } catch (error: any) {
        if (classifyJobFailure(error) === "cancelled") {
          await cancelJob(workerJobId, error?.message || "Job cancelled");
        } else {
          await failJob(workerJobId, error?.message || "Unknown error", "failed", describeJobFailure(error));
        }
        throw error;
      }
    });
  } catch (error: any) {
    const durationMs = Date.now() - startTime;
    jobsProcessed++;

    logger.error(`[Worker] Job ${job.id} failed before execution`, {
      error: error.message,
      durationMs,
    });

    checkRecycle();

    return {
      success: false,
      error: error.message || "Unknown error",
      durationMs,
    };
  }
};

// Verificar si debemos auto-reciclarnos
const checkRecycle = () => {
  if (isShuttingDown || recycleRequested) return;

  let reason = "";

  if (maxJobsTarget > 0 && jobsProcessed >= maxJobsTarget) {
    reason = `max_jobs_reached (${jobsProcessed}/${maxJobsTarget}, base: ${settings.WORKER_MAX_JOBS})`;
  } else {
    const rssMB = process.memoryUsage().rss / 1024 / 1024;
    if (settings.WORKER_MAX_RSS_MB > 0 && rssMB > settings.WORKER_MAX_RSS_MB) {
      reason = `memory_exceeded (${rssMB.toFixed(0)}MB/${settings.WORKER_MAX_RSS_MB}MB)`;
    }
  }

  if (!reason) return;

  if (hasMaster) {
    // Pedir al master que nos recicle (spawna nuevo hijo primero)
    recycleRequested = true;
    logger.info(`[Worker] Requesting recycle: ${reason}`);
    process.send!({ type: "recycle", reason });
  } else {
    // Modo standalone — shutdown directo (comportamiento original)
    logger.info(`[Worker] Recycling: ${reason}`);
    gracefulShutdown(reason);
  }
};

// Shutdown graceful
const gracefulShutdown = async (reason: string) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`[Worker] Shutting down: ${reason}`);

  // Cerrar el worker (deja de aceptar jobs, espera los activos)
  if (worker) {
    await worker.close();
  }

  logger.info(`[Worker] Shutdown complete. Total jobs processed: ${jobsProcessed}`);
  process.exit(0);
};

// Crear el worker de BullMQ
const worker = new Worker<WorkerPayload, JobResult>(
  QUEUE_NAME,
  processJob,
  {
    connection: getRedisConnection(),
    concurrency: settings.WORKER_CONCURRENCY,
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 1000 },
  }
);

// Redis connection health tracking
let redisDisconnectedSince: number | null = null;
const REDIS_MAX_DISCONNECT_MS = 60_000; // Si lleva 60s sin Redis, reciclarse

// Event handlers
worker.on("completed", (job) => {
  logger.debug(`[Worker] Job ${job.id} completed`);
});

worker.on("failed", (job, err) => {
  logger.error(`[Worker] Job ${job?.id} failed:`, err.message);
});

worker.on("error", (err) => {
  const msg = err?.message || "";
  const isRedisError = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "READONLY", "UNCERTAIN_STATE"].some(
    (e) => msg.includes(e)
  );

  if (isRedisError) {
    if (!redisDisconnectedSince) {
      redisDisconnectedSince = Date.now();
      logger.warn(`[Worker] Redis connection lost, waiting for reconnect...`);
    } else {
      const elapsed = Date.now() - redisDisconnectedSince;
      if (elapsed > REDIS_MAX_DISCONNECT_MS) {
        logger.error(`[Worker] Redis unavailable for ${Math.round(elapsed / 1000)}s, recycling worker`);
        gracefulShutdown("redis_unavailable");
      }
    }
  } else {
    logger.error("[Worker] Worker error:", err);
  }
});

worker.on("ready", () => {
  redisDisconnectedSince = null;
  logger.info("[Worker] Ready and waiting for jobs");
  if (hasMaster) {
    process.send!({ type: "ready" });
  }
});

worker.on("closing", () => {
  logger.info("[Worker] Closing...");
});

worker.on("closed", () => {
  logger.info("[Worker] Closed");
});

// Signals para graceful shutdown
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Escuchar comandos del master (si existe)
if (hasMaster) {
  process.on("message", (message: any) => {
    if (message?.type === "shutdown") {
      logger.info("[Worker] Master requested shutdown");
      gracefulShutdown("master_requested");
    }
  });
}

// Monitor cada 30 segundos (solo memoria - KEDA controla scale-to-zero)
const monitorInterval = setInterval(() => {
  if (isShuttingDown) return;

  const mem = process.memoryUsage();
  const rssMB = mem.rss / 1024 / 1024;
  const heapUsedMB = mem.heapUsed / 1024 / 1024;

  logger.debug(`[Worker] Memory: RSS=${rssMB.toFixed(0)}MB, Heap=${heapUsedMB.toFixed(0)}MB, Jobs=${jobsProcessed}`);

  // Check de reciclaje por memoria
  checkRecycle();
}, 30000);

// Cleanup del interval en shutdown
process.on("exit", () => {
  clearInterval(monitorInterval);
});

// Startup log
logger.info(`[Worker] Started`, {
  pid: process.pid,
  concurrency: settings.WORKER_CONCURRENCY,
  maxJobs: settings.WORKER_MAX_JOBS,
  maxJobsTarget,
  maxRssMB: settings.WORKER_MAX_RSS_MB,
  queueName: QUEUE_NAME,
});
