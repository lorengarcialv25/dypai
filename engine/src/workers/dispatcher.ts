import { WorkerPool } from "./pool";
import {
  cancelJob,
  createJob,
  markJobRunning,
  completeJob,
  failJob,
  getJob,
  requestJobCancellation,
  isJobCancellationRequested,
  touchJobHeartbeat,
} from "./jobStore";
import type { WorkerPayload } from "./protocol";
import { getSettings } from "../core/config";
import { v4 as uuidv4 } from "uuid";
import { logger } from "../core/logger";

// BullMQ imports (solo se usan en modo distributed)
import {
  addJob as bullmqAddJob,
  waitForJob as bullmqWaitForJob,
  getQueueStats as bullmqGetQueueStats,
  type JobResult,
} from "./queue";

import { executeWorkerPayload, prepareWorkerPayload } from "./runtime";
import { JobCancelledError, classifyJobFailure, describeJobFailure, jobResultError } from "./run-failure";
import { jobWaitTimeoutMs } from "./timeouts";

const settings = getSettings();

// Modo inline: ejecutar workflows directo en el proceso principal (sin workers)
const isInlineMode = !settings.ASYNC_EXECUTION_ENABLED;

const executeInline = async (payload: WorkerPayload): Promise<any> => executeWorkerPayload(payload);

// ============================================================================
// MODO LOCAL (Piscina) - Cola in-memory + worker threads
// ============================================================================

type QueueItem = {
  jobId: string;
  payload: WorkerPayload;
  queuedAt: number;
};

let pool: WorkerPool | null = null;
const localQueue: QueueItem[] = [];
const waiters = new Map<string, { resolve: (value: any) => void; reject: (reason?: any) => void }>();
let isDraining = false;

const MAX_QUEUE_SIZE = 1000;
const QUEUE_TIMEOUT_MS = 60000;
const JOB_HEARTBEAT_INTERVAL_MS = Math.min(5000, Math.max(1000, Math.floor(settings.JOB_TIMEOUT_MS / 10)));

const initLocalPool = () => {
  if (!pool && settings.WORKER_MODE === "local") {
    pool = new WorkerPool(settings.WORKER_POOL_SIZE);
    pool.start();
    logger.info("[Dispatcher] Local mode: Piscina pool initialized");
  }
  return pool;
};

const buildJobRecordInput = (jobId: string, payload: WorkerPayload) => ({
  id: jobId,
  endpointName: payload.endpointName,
  workflowId: payload.workflowId,
  projectId: payload.projectId,
  executionId: payload.identity?.execution_id || payload.executionId,
});

const buildRunningJobMeta = (payload: WorkerPayload) => ({
  executionId: payload.identity?.execution_id || payload.executionId,
  workerMode: "local" as const,
  workerPid: process.pid,
});

const runLocalJobWithHeartbeat = async (
  jobId: string,
  payload: WorkerPayload,
  executor: (abortSignal: AbortSignal) => Promise<any>
) => {
  const abortController = new AbortController();
  const heartbeatTimer = setInterval(() => {
    void touchJobHeartbeat(jobId);
    void isJobCancellationRequested(jobId)
      .then((cancelRequested) => {
        if (cancelRequested && !abortController.signal.aborted) {
          abortController.abort(new JobCancelledError());
        }
      })
      .catch((error) => logger.warn("[Dispatcher] Failed to poll job cancellation", error));
  }, JOB_HEARTBEAT_INTERVAL_MS);

  if (await isJobCancellationRequested(jobId)) {
    clearInterval(heartbeatTimer);
    await cancelJob(jobId, "Job cancelled");
    throw new JobCancelledError();
  }

  await markJobRunning(jobId, buildRunningJobMeta(payload));
  await touchJobHeartbeat(jobId);

  try {
    const result = await executor(abortController.signal);
    await completeJob(jobId, result);
    return result;
  } catch (error: any) {
    const message = error?.message || "Job failed";
    // Typed first (DYP-266): an expectation whose id or message says
    // "timeout" must not turn the job into a timeout.
    const status = classifyJobFailure(error);
    await failJob(jobId, message, status, describeJobFailure(error));
    throw error;
  } finally {
    clearInterval(heartbeatTimer);
  }
};

const insertByPriority = (item: QueueItem) => {
  const priority = item.payload.priority || 0;
  let low = 0;
  let high = localQueue.length;

  while (low < high) {
    const mid = (low + high) >>> 1;
    const midPriority = localQueue[mid].payload.priority || 0;
    if (midPriority > priority) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }

  localQueue.splice(low, 0, item);
};

const drainQueue = async () => {
  if (isDraining || !pool) return;
  isDraining = true;

  while (localQueue.length > 0) {
    const activePool = pool;
    if (!activePool) break;

    if (!activePool.hasAvailableWorker()) {
      setTimeout(drainQueue, 50);
      break;
    }

    const item = localQueue.shift();
    if (!item) continue;

    const waitTime = Date.now() - item.queuedAt;
    if (waitTime > QUEUE_TIMEOUT_MS) {
      await failJob(item.jobId, "Job expired in queue", "timeout");
      const waiter = waiters.get(item.jobId);
      if (waiter) {
        waiters.delete(item.jobId);
        waiter.reject(new Error("Job expired in queue"));
      }
      continue;
    }

    try {
      const current = await getJob(item.jobId);
      if (current?.status === "cancelled") {
        const waiter = waiters.get(item.jobId);
        if (waiter) {
          waiters.delete(item.jobId);
          waiter.reject(new JobCancelledError());
        }
        continue;
      }

      const result = await runLocalJobWithHeartbeat(
        item.jobId,
        item.payload,
        (abortSignal) => activePool.execute(item.jobId, item.payload, abortSignal)
      );

      const waiter = waiters.get(item.jobId);
      if (waiter) {
        waiters.delete(item.jobId);
        waiter.resolve(result);
      }
    } catch (error: any) {
      const waiter = waiters.get(item.jobId);
      if (waiter) {
        waiters.delete(item.jobId);
        // The original error keeps its `code` / `reason_code` (DYP-266), so a
        // caller waiting on the local pool sees what inline mode would throw.
        waiter.reject(error instanceof Error ? error : new Error(error?.message || "Job failed"));
      }
    }
  }

  isDraining = false;
};

// ============================================================================
// MODO DISTRIBUTED (BullMQ) - Cola Redis + procesos separados
// ============================================================================

const submitJobDistributed = async (payload: WorkerPayload): Promise<string> => {
  const job = await bullmqAddJob(payload);
  await createJob(buildJobRecordInput(job.id!, payload));
  logger.debug(`[Dispatcher] Distributed mode: Job ${job.id} queued`);
  return job.id!;
};

const submitJobAndWaitDistributed = async (payload: WorkerPayload): Promise<any> => {
  const job = await bullmqAddJob(payload);
  await createJob(buildJobRecordInput(job.id!, payload));
  logger.debug(`[Dispatcher] Distributed mode: Job ${job.id} queued, waiting...`);

  let result: JobResult;
  try {
    result = await bullmqWaitForJob(job, jobWaitTimeoutMs(payload));
  } catch (error) {
    await requestJobCancellation(job.id!, "Client wait timeout");
    throw error;
  }

  if (!result.success) {
    throw jobResultError(result);
  }

  return result.result;
};

// ============================================================================
// API PÚBLICA (misma interfaz para ambos modos)
// ============================================================================

export const submitJob = async (payload: WorkerPayload): Promise<string> => {
  const preparedPayload = await prepareWorkerPayload(payload);

  if (isInlineMode) {
    // Fire-and-forget en modo inline
    executeInline(preparedPayload).catch((err) => logger.error("[Dispatcher] Inline job failed:", err));
    return "inline-" + uuidv4();
  }
  if (settings.WORKER_MODE === "distributed") {
    return submitJobDistributed(preparedPayload);
  }

  // Modo local
  const p = initLocalPool();
  if (!p) throw new Error("Worker pool not initialized");

  if (localQueue.length >= MAX_QUEUE_SIZE) {
    throw new Error("Queue full - server overloaded, try again later");
  }

  const jobId = uuidv4();
  await createJob(buildJobRecordInput(jobId, preparedPayload));
  insertByPriority({ jobId, payload: preparedPayload, queuedAt: Date.now() });
  drainQueue();

  return jobId;
};

export const submitJobAndWait = async (payload: WorkerPayload): Promise<any> => {
  const preparedPayload = await prepareWorkerPayload(payload);

  if (isInlineMode) {
    return executeInline(preparedPayload);
  }
  if (settings.WORKER_MODE === "distributed") {
    return submitJobAndWaitDistributed(preparedPayload);
  }

  // Modo local
  const p = initLocalPool();
  if (!p) throw new Error("Worker pool not initialized");

  if (localQueue.length >= MAX_QUEUE_SIZE) {
    throw new Error("Queue full - server overloaded, try again later");
  }

  const jobId = uuidv4();
  await createJob(buildJobRecordInput(jobId, preparedPayload));
  insertByPriority({ jobId, payload: preparedPayload, queuedAt: Date.now() });
  drainQueue();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      waiters.delete(jobId);
      void requestJobCancellation(jobId, "Client wait timeout");
      reject(new Error("Job timeout"));
    }, jobWaitTimeoutMs(preparedPayload));

    waiters.set(jobId, {
      resolve: (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      },
    });
  });
};

// Ruta rápida para respuestas síncronas
export const submitJobAndWaitDirect = async (payload: WorkerPayload): Promise<any> => {
  const preparedPayload = await prepareWorkerPayload(payload);

  if (isInlineMode) {
    return executeInline(preparedPayload);
  }
  if (settings.WORKER_MODE === "distributed") {
    return submitJobAndWaitDistributed(preparedPayload);
  }

  // Modo local
  const p = initLocalPool();
  if (!p) throw new Error("Worker pool not initialized");

  const jobId = uuidv4();
  await createJob(buildJobRecordInput(jobId, preparedPayload));
  return runLocalJobWithHeartbeat(
    jobId,
    preparedPayload,
    (abortSignal) => p.executeWhenAvailable(jobId, preparedPayload, abortSignal)
  );
};

export const getWorkerPoolStats = () => {
  if (settings.WORKER_MODE === "distributed") {
    return {
      mode: "distributed",
      message: "Use GET /admin/queue for BullMQ stats",
    };
  }

  const p = initLocalPool();
  return p ? { mode: "local", ...p.getStats() } : { mode: "local", error: "Pool not initialized" };
};

export const getQueueStats = async () => {
  if (settings.WORKER_MODE === "distributed") {
    const stats = await bullmqGetQueueStats();
    return { mode: "distributed", ...stats };
  }

  return {
    mode: "local",
    queueLength: localQueue.length,
    maxQueueSize: MAX_QUEUE_SIZE,
    waitersCount: waiters.size,
  };
};

export const resetWorkerCircuitBreaker = (workerId?: number) => {
  if (settings.WORKER_MODE === "distributed") {
    logger.info("[Dispatcher] Circuit breaker reset not needed in distributed mode");
    return;
  }

  const p = initLocalPool();
  if (p) {
    p.resetCircuitBreaker(workerId);
  }
};

// Log del modo activo al iniciar
logger.info(`[Dispatcher] Mode: ${settings.WORKER_MODE}`);
if (settings.WORKER_MODE === "local") {
  initLocalPool();
}
