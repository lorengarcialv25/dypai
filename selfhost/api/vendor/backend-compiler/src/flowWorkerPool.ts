/**
 * Persistent warm pool of compiler CHILD PROCESSES.
 *
 * User .flow.ts modules are arbitrary code. They must not run in the HTTP
 * process: synchronous top-level code can wedge the event loop and native
 * runtime failures can abort the whole Bun process.
 *
 * This used to be a pool of Bun Worker threads. Production and Linux/x64 stress
 * tests showed that repeatedly creating/retiring those Workers can segfault Bun
 * itself. A child process is the required fault boundary:
 *
 * - timeout/runaway code -> SIGKILL only the offending child;
 * - child crash/segfault -> the parent stays alive and replaces it;
 * - normal recycling -> the child exits itself, with an OS-process boundary;
 * - one task per child -> no innocent sibling task is lost.
 *
 * The pool stays warm, cache hits never reach it, and the FIFO remains bounded.
 */
import type { Subprocess } from "bun";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CompileFlowProcessResponse,
  CompileFlowRequest,
  CompileFlowResult,
  CompileFlowSourceOptions,
} from "./flowCompileCore";
import { compileBudgetFailure, FlowCompileTimeoutError, resolveCompileTimeoutMs, type CompilePhase } from "./compileBudget";

const CHILD_ENTRY = fileURLToPath(new URL("./flowCompilerProcess.ts", import.meta.url));
const CHILD_READY_TIMEOUT_MS = 10_000;
const GRACEFUL_EXIT_FALLBACK_MS = 5_000;
const SPAWN_RETRY_BASE_MS = 100;
const SPAWN_RETRY_MAX_MS = 5_000;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// Sampled when the pool starts so tests can reconfigure it between runs.
let POOL_SIZE = envInt("DYPAI_FLOW_WORKER_POOL_SIZE", 2);
let QUEUE_MAX = envInt("DYPAI_FLOW_WORKER_QUEUE_MAX", 200);
let MAX_TASKS_PER_PROCESS = envInt("DYPAI_FLOW_WORKER_MAX_TASKS", 50);

function sampleEnvConfig(): void {
  POOL_SIZE = envInt("DYPAI_FLOW_WORKER_POOL_SIZE", 2);
  QUEUE_MAX = envInt("DYPAI_FLOW_WORKER_QUEUE_MAX", 200);
  MAX_TASKS_PER_PROCESS = envInt("DYPAI_FLOW_WORKER_MAX_TASKS", 50);
}

type Resolver = (result: CompileFlowResult) => void;

type ActiveTask = {
  id: number;
  diagFile: string;
  resolve: Resolver;
  timer: ReturnType<typeof setTimeout>;
  phase: CompilePhase;
};

type QueuedTask = {
  req: CompileFlowRequest;
  resolve: Resolver;
};

type Slot = {
  process: Subprocess;
  ready: boolean;
  wasReady: boolean;
  taskCount: number;
  active: ActiveTask | null;
  retiring: boolean;
  closed: boolean;
  startupTimer: ReturnType<typeof setTimeout> | null;
  retireFallback: ReturnType<typeof setTimeout> | null;
};

type PoolTelemetry = {
  processesSpawned: number;
  processesExited: number;
  gracefulRetires: number;
  forcedKills: number;
  unexpectedExits: number;
  spawnFailures: number;
};

const emptyTelemetry = (): PoolTelemetry => ({
  processesSpawned: 0,
  processesExited: 0,
  gracefulRetires: 0,
  forcedKills: 0,
  unexpectedExits: 0,
  spawnFailures: 0,
});

let slots: Slot[] = [];
const queue: QueuedTask[] = [];
let nextTaskId = 1;
let started = false;
let telemetry = emptyTelemetry();
let spawnFailureStreak = 0;
let refillTimer: ReturnType<typeof setTimeout> | null = null;

function compileFailure(diagFile: string, message: string): CompileFlowResult {
  return {
    ok: false,
    diagnostics: [{
      severity: "error",
      rule: "flow_compile_failed",
      message,
      file: diagFile,
    }],
  };
}

function overloadedResult(diagFile: string): CompileFlowResult {
  return {
    ok: false,
    diagnostics: [{
      severity: "error",
      rule: "flow_compiler_overloaded",
      message: "Backend compiler is busy; too many concurrent flow compiles. Retry shortly.",
      file: diagFile,
    }],
  };
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

function killProcess(slot: Slot): void {
  if (slot.closed || slot.process.exitCode !== null) return;
  try {
    // SIGKILL is intentional: this path is used for synchronous infinite loops
    // and as a graceful-exit backstop. The target is a separate OS process, so
    // this cannot corrupt the parent Bun runtime.
    slot.process.kill("SIGKILL");
  } catch {
    // It may have exited between exitCode and kill().
  }
}

function removeSlot(slot: Slot): void {
  const index = slots.indexOf(slot);
  if (index !== -1) slots.splice(index, 1);
}

function scheduleRefill(): void {
  if (!started || refillTimer) return;
  const delay = Math.min(
    SPAWN_RETRY_BASE_MS * (2 ** Math.min(spawnFailureStreak, 6)),
    SPAWN_RETRY_MAX_MS,
  );
  refillTimer = setTimeout(() => {
    refillTimer = null;
    fillPool();
  }, delay);
  unrefTimer(refillTimer);
}

function fillPool(): void {
  if (!started) return;
  while (slots.length < Math.max(1, POOL_SIZE)) {
    try {
      slots.push(spawnSlot());
    } catch {
      telemetry.spawnFailures += 1;
      spawnFailureStreak += 1;
      scheduleRefill();
      break;
    }
  }
}

function describeExit(slot: Slot, exitCode: number): string {
  const signal = slot.process.signalCode;
  if (signal) return `Compile process crashed (${signal}).`;
  return `Compile process exited unexpectedly (code ${exitCode}).`;
}

function onProcessExit(slot: Slot, exitCode: number): void {
  if (slot.closed) return;
  slot.closed = true;
  telemetry.processesExited += 1;
  if (slot.retireFallback) {
    clearTimeout(slot.retireFallback);
    slot.retireFallback = null;
  }
  if (slot.startupTimer) {
    clearTimeout(slot.startupTimer);
    slot.startupTimer = null;
  }

  if (slot.retiring || !started) return;

  telemetry.unexpectedExits += 1;
  const active = slot.active;
  if (active) {
    clearTimeout(active.timer);
    slot.active = null;
    active.resolve(compileFailure(active.diagFile, describeExit(slot, exitCode)));
  }
  removeSlot(slot);

  // A child that never became ready is probably failing during boot. Back off
  // to avoid a fork bomb. A previously healthy child is replaced immediately.
  if (slot.wasReady) {
    fillPool();
  } else {
    spawnFailureStreak += 1;
    scheduleRefill();
  }
  pump();
}

function onProcessMessage(slot: Slot, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const message = raw as CompileFlowProcessResponse;

  if (message.type === "ready") {
    if (slot.retiring || slot.closed) {
      killProcess(slot);
      return;
    }
    slot.ready = true;
    slot.wasReady = true;
    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }
    spawnFailureStreak = 0;
    pump();
    return;
  }

  if (message.type !== "result" && message.type !== "phase") return;
  const active = slot.active;
  if (!active || active.id !== message.id) return;
  if (message.type === "phase") {
    active.phase = message.phase;
    return;
  }

  clearTimeout(active.timer);
  slot.active = null;
  slot.taskCount += 1;

  let result: CompileFlowResult;
  try {
    result = JSON.parse(message.resultJson) as CompileFlowResult;
  } catch {
    result = compileFailure(active.diagFile, "Compiler process returned an unparseable result.");
  }
  active.resolve(result);

  if (Array.isArray(result?.diagnostics) && result.diagnostics.some((item) => item?.rule === "flow_compile_timeout")) {
    // An import Promise timeout does not stop its module's async work. Never
    // reuse that child, even if its own timer narrowly beat the supervisor.
    retireSlot(slot, "force");
  } else if (slot.taskCount >= MAX_TASKS_PER_PROCESS) {
    retireSlot(slot, "graceful");
  }
  pump();
}

function spawnSlot(): Slot {
  const slot: Slot = {
    process: null!,
    ready: false,
    wasReady: false,
    taskCount: 0,
    active: null,
    retiring: false,
    closed: false,
    startupTimer: null,
    retireFallback: null,
  };

  const child = Bun.spawn([process.execPath, CHILD_ENTRY], {
    stdio: ["ignore", "inherit", "inherit"],
    env: process.env,
    ipc(message) {
      onProcessMessage(slot, message);
    },
  });
  slot.process = child;
  telemetry.processesSpawned += 1;
  slot.startupTimer = setTimeout(() => {
    slot.startupTimer = null;
    if (slot.ready || slot.closed || slot.retiring) return;
    telemetry.spawnFailures += 1;
    spawnFailureStreak += 1;
    retireSlot(slot, "force");
  }, CHILD_READY_TIMEOUT_MS);
  unrefTimer(slot.startupTimer);
  void child.exited.then(
    (exitCode) => onProcessExit(slot, exitCode),
    () => onProcessExit(slot, -1),
  );
  return slot;
}

type RetireReason = "graceful" | "force";

function retireSlot(slot: Slot, reason: RetireReason): void {
  if (slot.retiring) return;
  slot.retiring = true;
  slot.ready = false;
  if (slot.startupTimer) {
    clearTimeout(slot.startupTimer);
    slot.startupTimer = null;
  }
  removeSlot(slot);

  // Install the replacement before stopping the old process. It will only
  // receive work after its explicit "ready" handshake.
  if (started) fillPool();

  if (reason === "graceful") {
    telemetry.gracefulRetires += 1;
    try {
      slot.process.send({ type: "shutdown" });
      slot.retireFallback = setTimeout(() => {
        slot.retireFallback = null;
        if (!slot.closed) {
          telemetry.forcedKills += 1;
          killProcess(slot);
        }
      }, GRACEFUL_EXIT_FALLBACK_MS);
      unrefTimer(slot.retireFallback);
    } catch {
      telemetry.forcedKills += 1;
      killProcess(slot);
    }
  } else {
    telemetry.forcedKills += 1;
    killProcess(slot);
  }
}

function ensureStarted(): void {
  if (started) return;
  sampleEnvConfig();
  telemetry = emptyTelemetry();
  spawnFailureStreak = 0;
  started = true;
  fillPool();
}

function dispatch(slot: Slot, task: QueuedTask): void {
  const timeoutMs = task.req.timeoutMs;
  const timer = setTimeout(() => {
    const active = slot.active;
    if (!active || active.id !== task.req.id) return;
    slot.active = null;
    active.resolve(compileBudgetFailure(new FlowCompileTimeoutError(timeoutMs, active.phase), active.diagFile)!);
    retireSlot(slot, "force");
    pump();
  }, timeoutMs);
  unrefTimer(timer);

  slot.active = {
    id: task.req.id,
    diagFile: task.req.diagFile,
    resolve: task.resolve,
    timer,
    phase: "dispatch",
  };

  try {
    slot.process.send({ type: "compile", request: task.req });
  } catch {
    clearTimeout(timer);
    slot.active = null;
    task.resolve(compileFailure(task.req.diagFile, "Could not send work to the isolated compiler process."));
    retireSlot(slot, "force");
    pump();
  }
}

function pump(): void {
  for (const slot of slots) {
    if (!slot.ready || slot.retiring || slot.active) continue;
    const task = queue.shift();
    if (!task) break;
    dispatch(slot, task);
  }
}

export function warmFlowWorkerPool(): void {
  ensureStarted();
}

export type CompileFlowViaPoolOptions = CompileFlowSourceOptions & {
  protocol?: 1 | 2;
  needsBundle?: boolean;
  entryRelPath?: string;
  entrySource?: string;
  dependencies?: CompileFlowRequest["dependencies"];
  closureHash?: string;
  taskTempRoot?: string;
};

async function isSafeTaskTempRoot(path: string): Promise<boolean> {
  try {
    const [realRoot, realTmp] = await Promise.all([realpath(path), realpath(tmpdir())]);
    const normalizedRoot = realRoot.replace(/\\/g, "/");
    const normalizedTmp = realTmp.replace(/\\/g, "/").replace(/\/+$/, "");
    const relative = normalizedRoot.slice(normalizedTmp.length + 1);
    return normalizedRoot.startsWith(`${normalizedTmp}/`)
      && relative.startsWith("dypai-flow-task-")
      && !relative.includes("/");
  } catch {
    return false;
  }
}

export async function compileFlowViaPool(
  rawSource: string,
  diagFile: string,
  importBust: string,
  options: CompileFlowViaPoolOptions = {},
): Promise<CompileFlowResult> {
  let timeoutMs: number;
  try {
    timeoutMs = resolveCompileTimeoutMs(options.timeoutMs);
  } catch (error) {
    const failure = compileBudgetFailure(error, diagFile);
    if (failure) return failure;
    throw error;
  }
  ensureStarted();
  if (options.taskTempRoot && !(await isSafeTaskTempRoot(options.taskTempRoot))) {
    return {
      ok: false,
      diagnostics: [{
        severity: "error",
        rule: "flow_shared_import_unsafe_path",
        message: "Compile task temp root is outside the parent-owned DYPAI temp directory.",
        file: diagFile,
      }],
    };
  }
  const ownsTaskTempRoot = !options.taskTempRoot;
  const taskTempRoot = options.taskTempRoot
    ?? await mkdtemp(join(tmpdir(), "dypai-flow-task-"));
  const req: CompileFlowRequest = {
    id: nextTaskId++,
    rawSource,
    diagFile,
    // sha256-derived content id from the caller — NOT a weak FNV hash.
    importBust,
    adapt: options.adapt !== false,
    catalog: options.capabilityCatalog ?? null,
    timeoutMs,
    protocol: options.protocol,
    needsBundle: options.needsBundle,
    entryRelPath: options.entryRelPath,
    entrySource: options.entrySource,
    dependencies: options.dependencies,
    closureHash: options.closureHash,
    taskTempRoot,
  };

  if (queue.length >= QUEUE_MAX) {
    if (ownsTaskTempRoot) {
      await rm(taskTempRoot, { recursive: true, force: true }).catch(() => {});
    }
    return overloadedResult(diagFile);
  }

  try {
    return await new Promise<CompileFlowResult>((resolve) => {
      queue.push({ req, resolve });
      pump();
    });
  } finally {
    if (ownsTaskTempRoot) {
      await rm(taskTempRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Test/process-shutdown helper. Killing an OS child is safe for the parent even
 * if that child is currently wedged in user code.
 */
export function __shutdownFlowWorkerPool(): void {
  started = false;
  if (refillTimer) {
    clearTimeout(refillTimer);
    refillTimer = null;
  }

  const shutdownResult = (file: string) =>
    compileFailure(file, "Compiler process pool shut down before the task completed.");

  for (const task of queue.splice(0)) {
    task.resolve(shutdownResult(task.req.diagFile));
  }
  for (const slot of slots.splice(0)) {
    slot.retiring = true;
    if (slot.startupTimer) clearTimeout(slot.startupTimer);
    if (slot.retireFallback) clearTimeout(slot.retireFallback);
    if (slot.active) {
      clearTimeout(slot.active.timer);
      slot.active.resolve(shutdownResult(slot.active.diagFile));
      slot.active = null;
    }
    killProcess(slot);
  }
}

export function flowWorkerPoolStats(): {
  mode: "process";
  size: number;
  ready: number;
  queued: number;
  busy: number;
} & PoolTelemetry {
  return {
    mode: "process",
    size: slots.length,
    ready: slots.filter((slot) => slot.ready).length,
    queued: queue.length,
    busy: slots.filter((slot) => slot.active !== null).length,
    ...telemetry,
  };
}
