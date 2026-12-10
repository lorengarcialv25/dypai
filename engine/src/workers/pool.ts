import Piscina from "piscina";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";
import type { WorkerPayload } from "./protocol";
import { jobWaitTimeoutMs } from "./timeouts";
import { JobCancelledError, JobTimeoutError } from "./run-failure";

const settings = getSettings();

export class WorkerPool {
  private pool: Piscina;
  private jobsHandled = 0;

  constructor(private size: number) {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const workerPath = path.join(currentDir, "worker-piscina.ts");

    this.pool = new Piscina({
      filename: workerPath,
      minThreads: settings.WORKER_POOL_SIZE_MIN,
      maxThreads: size,
      concurrentTasksPerWorker: settings.WORKER_CONCURRENCY,
      idleTimeout: settings.WORKER_IDLE_TIMEOUT_MS || undefined,
      maxQueue: 1000,
      // Reciclar workers después de N tareas
      ...(settings.WORKER_MAX_JOBS > 0 && { tasksPerWorker: settings.WORKER_MAX_JOBS }),
      // Tope de heap por worker: si el código de usuario dispara el heap, el thread
      // muere de forma aislada y Piscina lo recicla, en vez de arriesgar el proceso
      // entero (que en pool sirve jobs de otros tenants). Alineado con el límite
      // reactivo de RSS, así que no afecta a cargas que hoy ya pasan ese umbral.
      resourceLimits: { maxOldGenerationSizeMb: settings.WORKER_MAX_RSS_MB },
    });

    // Log de errores del pool
    this.pool.on("error", (err) => {
      logger.error("[Piscina Pool] Error:", err);
    });

    logger.info(`[Piscina Pool] Initialized with ${size} max threads, ${settings.WORKER_CONCURRENCY} concurrent tasks per worker`);
  }

  public start() {
    // Piscina arranca workers bajo demanda, no necesita start() explícito
    logger.info("[Piscina Pool] Ready");
  }

  public async execute(_jobId: string, payload: WorkerPayload, abortSignal?: AbortSignal): Promise<any> {
    const timeoutSignal = AbortSignal.timeout(jobWaitTimeoutMs(payload));
    const controller = new AbortController();
    const cleanups: Array<() => void> = [];

    const bindSignal = (signal: AbortSignal | undefined) => {
      if (!signal) return;

      const onAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(signal.reason);
        }
      };

      if (signal.aborted) {
        onAbort();
        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    };

    bindSignal(timeoutSignal);
    bindSignal(abortSignal);

    try {
      const result = await this.pool.run(payload, {
        signal: controller.signal,
      });
      this.jobsHandled++;
      return result;
    } catch (error: any) {
      if (abortSignal?.aborted) {
        if (abortSignal.reason instanceof Error) {
          throw abortSignal.reason;
        }
        throw new JobCancelledError();
      }

      // Piscina lanza errores con mensajes descriptivos
      if (timeoutSignal.aborted || error.name === "AbortError" || error.message?.includes("timeout")) {
        throw new JobTimeoutError();
      }
      throw error;
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  }

  public async executeWhenAvailable(jobId: string, payload: WorkerPayload, abortSignal?: AbortSignal): Promise<any> {
    // Piscina maneja la cola internamente, simplemente ejecutamos
    return this.execute(jobId, payload, abortSignal);
  }

  public hasAvailableWorker(): boolean {
    // Piscina maneja esto internamente con su cola
    return this.pool.queueSize < 1000;
  }

  public getStats() {
    return {
      poolSize: this.size,
      workerConcurrency: settings.WORKER_CONCURRENCY,
      workerConcurrencyMin: settings.WORKER_CONCURRENCY_MIN,
      // Stats de Piscina
      threads: this.pool.threads.length,
      completed: this.pool.completed,
      queueSize: this.pool.queueSize,
      jobsHandled: this.jobsHandled,
      utilization: this.pool.utilization,
    };
  }

  public resetCircuitBreaker(_workerId?: number) {
    // Piscina no tiene circuit breaker manual, los workers se recuperan automáticamente
    logger.info("[Piscina Pool] Circuit breaker reset requested (Piscina handles this automatically)");
  }

  public async destroy() {
    await this.pool.destroy();
  }
}
