/**
 * Worker Master Process - Zero-downtime worker recycling
 *
 * Run: bun run src/workers/worker-master.ts
 *
 * Mismo patrón que PHP-FPM, Gunicorn, Unicorn, Puma:
 * 1. Spawn worker-entry.ts como proceso hijo
 * 2. Cuando el hijo pide reciclaje (max_jobs/memoria), spawn nuevo hijo PRIMERO
 * 3. Solo mata al viejo cuando el nuevo está ready
 * 4. Si un hijo crashea, respawn con backoff exponencial
 * 5. Forward SIGTERM/SIGINT a los hijos para graceful shutdown
 */

import type { Subprocess } from "bun";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";

const settings = getSettings();

// --- State ---

interface Child {
  proc: Subprocess;
  ready: boolean;
}

let active: Child | null = null;
let pending: Child | null = null;
let isShuttingDown = false;
let consecutiveCrashes = 0;
let respawnTimer: ReturnType<typeof setTimeout> | null = null;

const MAX_BACKOFF_MS = 30_000;
const BASE_DELAY_MS = 1_000;

// --- Child lifecycle ---

function spawnChild(): Child {
  const child: Child = { proc: null!, ready: false };

  const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/worker-entry.ts`], {
    stdio: ["inherit", "inherit", "inherit"],
    env: process.env,
    ipc(message) {
      onMessage(child, message);
    },
  });

  child.proc = proc;
  proc.exited.then((code) => onExit(child, code));

  logger.info(`[Master] Spawned child PID ${proc.pid}`);
  return child;
}

function onMessage(child: Child, message: any) {
  if (message?.type === "ready") {
    child.ready = true;
    consecutiveCrashes = 0;

    if (child === pending) {
      const old = active;
      active = child;
      pending = null;

      if (old) {
        logger.info(
          `[Master] New child PID ${child.proc.pid} ready → stopping old PID ${old.proc.pid}`
        );
        try {
          old.proc.send({ type: "shutdown" });
        } catch {}
      } else {
        logger.info(`[Master] Child PID ${child.proc.pid} ready`);
      }
    }
  }

  if (message?.type === "recycle" && child === active && !pending && !isShuttingDown) {
    logger.info(`[Master] Child PID ${child.proc.pid} requests recycle: ${message.reason}`);
    pending = spawnChild();
  }
}

function onExit(child: Child, code: number | null) {
  logger.info(`[Master] Child PID ${child.proc.pid} exited (code ${code})`);

  if (isShuttingDown) return;

  if (child === active) {
    active = null;
    scheduleRespawn("active child died unexpectedly");
  }

  if (child === pending) {
    pending = null;
    if (!active) {
      scheduleRespawn("pending child failed during startup");
    }
  }
}

function scheduleRespawn(reason: string) {
  if (isShuttingDown || respawnTimer) return;

  consecutiveCrashes++;
  const delay = Math.min(BASE_DELAY_MS * 2 ** (consecutiveCrashes - 1), MAX_BACKOFF_MS);

  logger.warn(`[Master] ${reason}. Respawning in ${delay}ms (crash #${consecutiveCrashes})`);

  respawnTimer = setTimeout(() => {
    respawnTimer = null;
    if (!active && !pending && !isShuttingDown) {
      pending = spawnChild();
    }
  }, delay);
}

// --- Master shutdown (k8s SIGTERM) ---

async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (respawnTimer) clearTimeout(respawnTimer);

  logger.info("[Master] Shutting down...");

  const children = [active, pending].filter(Boolean) as Child[];
  for (const c of children) {
    try {
      c.proc.send({ type: "shutdown" });
    } catch {}
  }

  await Promise.race([
    Promise.all(children.map((c) => c.proc.exited)),
    new Promise((r) => setTimeout(r, 30_000)),
  ]);

  logger.info("[Master] Shutdown complete");
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// --- Start ---

pending = spawnChild();

logger.info(`[Master] Started (PID ${process.pid})`, {
  maxJobs: settings.WORKER_MAX_JOBS,
  maxRssMB: settings.WORKER_MAX_RSS_MB,
  concurrency: settings.WORKER_CONCURRENCY,
});