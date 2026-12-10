import { createInterface } from "node:readline";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";
import type { WorkerRequest, WorkerResponse } from "./protocol";
import { executeWorkerPayload } from "./runtime";

const settings = getSettings();

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

const send = (message: WorkerResponse) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg: WorkerRequest;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.type === "execute") {
    const { jobId, payload } = msg;
    try {
      // logger.debug(`Executing job ${jobId} for endpoint ${payload.endpointName}`);
      const result = await executeWorkerPayload(payload);
      send({ type: "result", jobId, result });
    } catch (error: any) {
      send({ type: "result", jobId, error: error?.message || "Worker error" });
    }
  }
});

send({ type: "ready" });

// Supervisor de memoria del worker - check cada 3 segundos para reacción rápida
const MEMORY_CHECK_INTERVAL_MS = 3000;
const MEMORY_WARNING_THRESHOLD = 0.85; // 85% del límite

let memoryWarningLogged = false;

const checkMemory = () => {
  const rssMB = process.memoryUsage().rss / 1024 / 1024;
  const maxRss = settings.WORKER_MAX_RSS_MB;

  if (maxRss > 0) {
    const usageRatio = rssMB / maxRss;

    // Warning al 85% del límite (solo una vez)
    if (usageRatio >= MEMORY_WARNING_THRESHOLD && !memoryWarningLogged) {
      console.error(`[Worker] Memory warning: ${rssMB.toFixed(1)}MB / ${maxRss}MB (${(usageRatio * 100).toFixed(0)}%)`);
      memoryWarningLogged = true;
    }

    // Hard kill al 100% del límite
    if (rssMB > maxRss) {
      console.error(`[Worker] Memory limit exceeded: ${rssMB.toFixed(1)}MB > ${maxRss}MB, exiting`);
      process.exit(0);
    }
  }

  // Enviar stats al pool
  send({ type: "stats", rssMB });
};

// Check inicial inmediato + intervalo regular
checkMemory();
setInterval(checkMemory, MEMORY_CHECK_INTERVAL_MS);
