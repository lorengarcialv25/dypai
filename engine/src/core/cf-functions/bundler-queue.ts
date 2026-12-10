/**
 * Cola BullMQ hacia el microservicio `dypai-cf-bundler` (bundling out-of-pool).
 * El engine ENCOLA el job y ESPERA su resultado (waitUntilFinished con timeout) → así
 * el deploy es durable y el engine sabe el resultado real (no un "OK a ciegas"). Mismo
 * patrón de conexión que `workers/queue.ts`.
 */
import { Queue, QueueEvents, type Job } from "bullmq";
import { buildRedisConnection } from "../redis-connection";
import { logger } from "../logger";

const QUEUE_NAME = "dypai-cf-bundles";

function conn() {
  return buildRedisConnection({ maxRetriesPerRequest: null, enableReadyCheck: false });
}

let queue: Queue | null = null;
let queueEvents: QueueEvents | null = null;

function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, {
      connection: conn(),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 50, attempts: 1 },
    });
    queue.on("error", (err) => logger.error("[cf-bundler queue] error:", err.message));
  }
  return queue;
}

function getQueueEvents(): QueueEvents {
  if (!queueEvents) {
    queueEvents = new QueueEvents(QUEUE_NAME, { connection: conn() });
    queueEvents.on("error", (err) => logger.error("[cf-bundler queueEvents] error:", err.message));
  }
  return queueEvents;
}

export interface BundleJobResult {
  ok: boolean;
  deployed?: boolean;
  skipped?: boolean;
  action?: string;
  script_name?: string;
  bytes?: number;
  error?: string;
  timedOut?: boolean;
}

/** Encola un job de bundling y espera su resultado (timeout). En timeout → {ok:false, timedOut}. */
export async function enqueueAndWaitBundle(data: Record<string, unknown>, timeoutMs: number): Promise<BundleJobResult> {
  let job: Job;
  try {
    job = await getQueue().add("bundle", data);
  } catch (err: any) {
    return { ok: false, error: `enqueue falló: ${String(err?.message || err)}` };
  }
  try {
    const res = (await job.waitUntilFinished(getQueueEvents(), timeoutMs)) as BundleJobResult;
    return res ?? { ok: true };
  } catch (err: any) {
    const msg = String(err?.message || err);
    const timedOut = /timed out|timeout/i.test(msg);
    return { ok: false, timedOut, error: msg };
  }
}
