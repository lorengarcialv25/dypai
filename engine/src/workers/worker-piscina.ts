import type { WorkerPayload } from "./protocol";
import { executeWorkerPayload } from "./runtime";

/**
 * Piscina worker entry point.
 *
 * In pool mode, the worker thread doesn't inherit AsyncLocalStorage from the
 * main thread. We re-establish the project context (SQL, config, projectId)
 * before executing the workflow.
 *
 * Optimization: config and database URL are passed in the payload from the
 * main thread to avoid a Redis round trip on every job (worker threads have
 * their own memory space and don't share the main thread's LRU cache).
 */
export default async function executeWorkflow(payload: WorkerPayload): Promise<any> {
  return executeWorkerPayload(payload);
}
