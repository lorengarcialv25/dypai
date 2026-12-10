import { Context, Next } from "hono";
import { createHash } from "crypto";
import { redisClient } from "../core/redis";
import { logger } from "../core/logger";
import { getProject } from "./project";
import { isPoolMode } from "../core/project-config";
import type { ProjectConfig } from "../core/project-config";

/**
 * Pool Gate — project-scoped plan limits for pooled engines.
 *
 * Rate limiting and concurrency are enforced with Redis when available, so
 * quotas are shared across all pool replicas. Local state is kept only for
 * dev fallback, queue bookkeeping, and health stats.
 */

// ─── Configuration ──────────────────────────────────────────────────────────

const CONC_TTL_SECONDS = 60;
const DEFAULT_RATE_WINDOW_MS = 1000;
const QUEUE_TIMEOUT_MS = 5000;

// ─── Errores de la cola: uno por causa (DYP-345) ────────────────────────────
// «Concurrency queue timeout» se conserva como prefijo: la sonda de capacidad y
// los runbooks lo buscan. Lo que cambia es que cada error dice qué pasó de
// verdad — agotar el presupuesto, que el llamante muriera o que la cola esté
// llena no son lo mismo, y el cliente los recibía todos como «no hay capacidad».

export class ConcurrencyQueueTimeoutError extends Error {
  constructor(waitMs: number, projectId: string, limit: number) {
    super(
      `Concurrency queue timeout (${waitMs}ms): no slot freed for project ${projectId} ` +
        `within the queue budget (limit ${limit})`,
    );
    this.name = "ConcurrencyQueueTimeoutError";
  }
}

export class ConcurrencyQueueAbortedError extends Error {
  constructor(elapsedMs: number, reason?: unknown) {
    const why = reason instanceof Error ? reason.message : "caller aborted";
    super(`Concurrency queue wait cancelled after ${elapsedMs}ms: ${why}`);
    this.name = "ConcurrencyQueueAbortedError";
  }
}

export class ConcurrencyQueueFullError extends Error {
  constructor(maxQueue: number) {
    super(`Too many queued requests (limit: ${maxQueue})`);
    this.name = "ConcurrencyQueueFullError";
  }
}

export interface GateAcquireOptions {
  /**
   * Tope de espera en cola, recortado al presupuesto del tamaño. Un hijo no
   * espera una plaza más tiempo del que le queda de vida a su llamante (DYP-346).
   */
  maxWaitMs?: number;
  /** Cancela la ESPERA en cola —no la ejecución— cuando el llamante muere (DYP-345). */
  signal?: AbortSignal;
  /** Observability hook; never used to make an admission decision. */
  onMetrics?: (metrics: GateAcquireMetrics) => void;
}

export interface GateAcquireMetrics {
  /** Total time spent acquiring, including FIFO queue time. */
  queueWaitMs: number;
  /** Time from the successful capacity probe to resolving the admission. */
  admitLatencyMs: number;
  queued: boolean;
}

function reportAcquireMetrics(
  callback: GateAcquireOptions["onMetrics"],
  metrics: GateAcquireMetrics,
): void {
  try {
    callback?.(metrics);
  } catch (error) {
    // Measurement is never allowed to change an admission decision.
    logger.warn("[pool-gate] Admission metrics callback failed", error);
  }
}

// ─── In-Memory State ────────────────────────────────────────────────────────

interface RateWindow {
  count: number;
  resetAt: number;
}

interface ProjectState {
  rps: RateWindow;
  concurrency: number;
  /** Capacidad Fase 2: ejecuciones vivas (admisión en modo enforce). */
  live: number;
  /** Capacidad Fase 2: contador sombra de trabajo (solo observa). */
  shadowWork: number;
  lastTouch: number;
}

const state = new Map<string, ProjectState>();
const localRateWindows = new Map<string, RateWindow>();

// Drop bookkeeping for projects idle this long — the maps otherwise grow
// monotonically with every distinct project ever served by the pod.
const STATE_IDLE_TTL_MS = 5 * 60 * 1000;

function getState(projectId: string): ProjectState {
  let s = state.get(projectId);
  if (!s) {
    s = { rps: { count: 0, resetAt: 0 }, concurrency: 0, live: 0, shadowWork: 0, lastTouch: Date.now() };
    state.set(projectId, s);
  } else {
    s.lastTouch = Date.now();
  }
  return s;
}

// Periodic sweep. Only evicts entries with NO active concurrency and an empty
// queue, so live limits are never lost; they're recreated lazily on the next
// request. localRateWindows entries are removed once their window has expired.
const stateSweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [projectId, s] of state) {
    const idle = now - s.lastTouch > STATE_IDLE_TTL_MS;
    const concQueue = queues.get(`${projectId}|conc`);
    const liveQueue = queues.get(`${projectId}|live`);
    const queuesEmpty = (!concQueue || concQueue.length === 0) && (!liveQueue || liveQueue.length === 0);
    if (idle && s.concurrency <= 0 && s.live <= 0 && s.shadowWork <= 0 && queuesEmpty) {
      state.delete(projectId);
      queues.delete(`${projectId}|conc`);
      queues.delete(`${projectId}|live`);
    }
  }
  for (const [key, window] of localRateWindows) {
    if (now >= window.resetAt) localRateWindows.delete(key);
  }
}, 60_000);
(stateSweepTimer as any)?.unref?.(); // don't keep the process alive for the sweep

function safeKeyPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9:_-]/g, "_").slice(0, 180) || "unknown";
}

function keyFingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function shouldFailOpen(): boolean {
  // Default ABIERTO (issue #91): si el gate de Redis falla, la admisión sigue
  // con los límites locales del pod en vez de rechazar tráfico. Los contadores
  // de Redis son leases con TTL de 60 s, así que el estado se autocura al
  // volver. POOL_GATE_FAIL_OPEN=false recupera el cierre estricto.
  return String(process.env.POOL_GATE_FAIL_OPEN ?? "true").toLowerCase() !== "false";
}

// ─── Redis health del gate: timeout + breaker (issue #91) ───────────────────
//
// Un Redis que ERRA se ve; un Redis que SE CUELGA (ventana de failover de
// sentinel, partición de red) colgaría la admisión entera sin esto. Cada
// llamada del gate corre con un timeout corto; tras BREAKER_THRESHOLD fallos
// seguidos se deja de llamar a Redis durante BREAKER_COOLDOWN_MS para no
// pagar el timeout en cada request. Cualquier éxito rearma todo.

const REDIS_OP_TIMEOUT_MS = 400;
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 5_000;

let gateRedisFailures = 0;
let gateBreakerOpenUntil = 0;
let gateDegradedSince: number | null = null;

function gateBreakerOpen(): boolean {
  return Date.now() < gateBreakerOpenUntil;
}

function noteGateRedisFailure(label: string, error: unknown): void {
  gateRedisFailures += 1;
  if (gateDegradedSince === null) {
    gateDegradedSince = Date.now();
    logger.error(
      `[gate-degraded] Redis gate failing (${label}) — admission continues on per-pod limits`,
      error,
    );
  }
  if (gateRedisFailures >= BREAKER_THRESHOLD && !gateBreakerOpen()) {
    gateBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
    logger.error(
      `[gate-degraded] breaker open ${BREAKER_COOLDOWN_MS}ms after ${gateRedisFailures} consecutive gate failures`,
    );
  }
}

function noteGateRedisSuccess(): void {
  if (gateDegradedSince !== null) {
    logger.warn(`[gate-recovered] Redis gate healthy again after ${Date.now() - gateDegradedSince}ms degraded`);
  }
  gateRedisFailures = 0;
  gateBreakerOpenUntil = 0;
  gateDegradedSince = null;
}

async function withGateRedis<T>(label: string, op: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      op(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`gate Redis op '${label}' timed out (${REDIS_OP_TIMEOUT_MS}ms)`)),
          REDIS_OP_TIMEOUT_MS,
        );
        (timer as any)?.unref?.();
      }),
    ]);
    noteGateRedisSuccess();
    return result;
  } catch (error) {
    noteGateRedisFailure(label, error);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Solo para tests: resetea el estado del breaker entre casos. */
export function __resetGateRedisHealthForTests(): void {
  gateRedisFailures = 0;
  gateBreakerOpenUntil = 0;
  gateDegradedSince = null;
}

// ─── Atomic Redis Scripts ───────────────────────────────────────────────────

const RATE_LIMIT_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', key) or '0')
if current >= limit then
  local pttl = redis.call('PTTL', key)
  return {0, current, pttl}
end
current = redis.call('INCR', key)
if current == 1 then
  redis.call('PEXPIRE', key, ttl)
end
local pttl = redis.call('PTTL', key)
return {1, current, pttl}
`;

const ACQUIRE_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', key) or '0')
if current >= limit then
  return {0, current}
end
current = redis.call('INCR', key)
redis.call('EXPIRE', key, ttl)
return {1, current}
`;

const RELEASE_LUA = `
local key = KEYS[1]
local ttl = tonumber(ARGV[1])
local val = tonumber(redis.call('GET', key) or '0')
if val <= 1 then
  redis.call('DEL', key)
  return 0
end
val = redis.call('DECR', key)
redis.call('EXPIRE', key, ttl)
return val
`;

// ─── Rate Limit ─────────────────────────────────────────────────────────────

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetMs: number;
  retryAfterSeconds: number;
  count: number;
  unavailable?: boolean;
}

function checkLocalRateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  let window = localRateWindows.get(key);
  if (!window || now >= window.resetAt) {
    window = { count: 0, resetAt: now + windowMs };
    localRateWindows.set(key, window);
  }

  window.count += 1;
  const resetMs = Math.max(1, window.resetAt - now);
  const allowed = window.count <= limit;

  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - window.count),
    resetMs,
    retryAfterSeconds: Math.max(1, Math.ceil(resetMs / 1000)),
    count: window.count,
  };
}

/**
 * Shared fixed-window limiter. Redis makes it process-wide across pool pods;
 * in local/dev without Redis it falls back to in-memory.
 */
export async function checkScopedRateLimit(
  scope: string,
  key: string,
  limit: number,
  windowMs: number = DEFAULT_RATE_WINDOW_MS,
): Promise<RateLimitResult> {
  if (limit <= 0) {
    return {
      allowed: true,
      limit,
      remaining: Number.MAX_SAFE_INTEGER,
      resetMs: windowMs,
      retryAfterSeconds: 1,
      count: 0,
    };
  }

  const safeScope = safeKeyPart(scope);
  const safeKey = keyFingerprint(key);
  const localKey = `${safeScope}:${safeKey}`;
  const redis = redisClient.getClient();

  if (!redis) {
    return checkLocalRateLimit(localKey, limit, windowMs);
  }

  if (gateBreakerOpen()) {
    if (shouldFailOpen()) return checkLocalRateLimit(localKey, limit, windowMs);
    return {
      allowed: false,
      limit,
      remaining: 0,
      resetMs: windowMs,
      retryAfterSeconds: 1,
      count: limit,
      unavailable: true,
    };
  }

  try {
    const raw = await withGateRedis("rate-limit", () => redis.eval(
      RATE_LIMIT_LUA,
      1,
      `poolgate:rl:${safeScope}:${safeKey}`,
      String(limit),
      String(windowMs),
    )) as [number, number, number];

    const allowed = Number(raw[0]) === 1;
    const count = Number(raw[1]) || 0;
    const resetMs = Math.max(1, Number(raw[2]) || windowMs);

    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - count),
      resetMs,
      retryAfterSeconds: Math.max(1, Math.ceil(resetMs / 1000)),
      count,
    };
  } catch (error) {
    logger.error("[pool-gate] Redis rate-limit check failed", error);
    if (shouldFailOpen()) {
      return checkLocalRateLimit(localKey, limit, windowMs);
    }
    return {
      allowed: false,
      limit,
      remaining: 0,
      resetMs: windowMs,
      retryAfterSeconds: 1,
      count: limit,
      unavailable: true,
    };
  }
}

/**
 * Middleware: project plan RPS. Applied to /api/* except admin routes.
 * Auth stays inside the pool gate; it has additional per-action limits in
 * routers/auth.ts.
 */
export async function poolGateMiddleware(c: Context, next: Next) {
  if (!isPoolMode()) return next();

  const path = c.req.path;
  if (path.startsWith("/api/v0/admin")) {
    return next();
  }

  const { projectId, config } = getProject(c);
  const result = await checkScopedRateLimit(
    "project-rps",
    projectId,
    config.rate_limit_rps,
    DEFAULT_RATE_WINDOW_MS,
  );

  const s = getState(projectId);
  s.rps = { count: result.count, resetAt: Date.now() + result.resetMs };

  c.header("X-RateLimit-Limit", String(config.rate_limit_rps));
  c.header("X-RateLimit-Remaining", String(result.remaining));
  // Unix seconds at which the window resets (same convention as GitHub/Supabase),
  // so a client can schedule instead of guessing from Retry-After (DYP-421).
  c.header("X-RateLimit-Reset", String(Math.ceil((Date.now() + result.resetMs) / 1000)));

  if (!result.allowed) {
    c.header("Retry-After", String(result.retryAfterSeconds));
    if (result.unavailable) {
      return c.json(
        { error: "Rate limit temporarily unavailable", retry_after: result.retryAfterSeconds },
        503,
      );
    }
    return c.json(
      { error: "Rate limit exceeded", limit: config.rate_limit_rps, retry_after: result.retryAfterSeconds },
      429,
    );
  }

  return next();
}

// ─── Concurrency Control with Priority Queue ───────────────────────────────
//
// When all global slots are busy, requests wait in a small per-pod queue. Redis
// is still the source of truth for slot acquisition, so multiple replicas cannot
// oversubscribe a project's plan.

function getMaxQueue(config: ProjectConfig): number {
  return Math.max(5, config.max_concurrency * 5);
}

/**
 * How long a request may wait for a slot: the size's own workflow budget.
 * Nobody in the market expires a queue on a fixed short fuse (capacity Fase 1);
 * the only immediate rejection left is queue depth. Falls back to the legacy
 * 5s fuse when the config carries no usable timeout.
 */
export function queueWaitMsFor(config: ProjectConfig): number {
  const seconds = Number(config.workflow_timeout_seconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return QUEUE_TIMEOUT_MS;
  return Math.min(Math.max(seconds * 1000, 1_000), 600_000);
}

interface QueuedRequest {
  resolve: () => void;
  reject: (err: Error) => void;
  config: ProjectConfig;
  priority: number;
  enqueuedAt: number;
  waitMs: number;
  deadline: number;
  limitOverride?: number;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Quita el listener de abort del llamante; se llama al liquidar la entrada. */
  detachAbort?: () => void;
  onMetrics?: (metrics: GateAcquireMetrics) => void;
}

const queues = new Map<string, QueuedRequest[]>();

/** Liquida una entrada: para su temporizador y suelta el listener de abort. */
function settleEntry(entry: QueuedRequest): void {
  entry.settled = true;
  if (entry.timer) clearTimeout(entry.timer);
  entry.detachAbort?.();
}

function reportQueuedFailure(entry: QueuedRequest): void {
  reportAcquireMetrics(entry.onMetrics, {
    queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
    admitLatencyMs: 0,
    queued: true,
  });
}

function removeFromQueue(queue: QueuedRequest[], entry: QueuedRequest): void {
  const idx = queue.indexOf(entry);
  if (idx !== -1) queue.splice(idx, 1);
}

/**
 * Despertador entre pods (DYP-345).
 *
 * La cola vive en la memoria de cada pod; las plazas viven en Redis. Una plaza
 * que se libera en OTRO pod —o que expira por el TTL de 60 s cuando su titular
 * murió sin soltarla— no dispara ningún `releaseSlot` aquí, y el que esperaba
 * no se enteraba hasta agotar su presupuesto entero: 90 s con el gate vacío.
 * Mientras haya alguien en alguna cola, este tick vuelve a pedir plaza para la
 * cabeza de cada una; con todas las colas vacías se apaga solo.
 */
const DRAIN_TICK_MS = 250;
let drainTicker: ReturnType<typeof setInterval> | null = null;
/** Claves con un drenaje en curso: dos a la vez (release + tick) reordenarían la cola. */
const draining = new Set<string>();

function ensureDrainTicker(): void {
  if (drainTicker) return;
  drainTicker = setInterval(() => {
    let pending = 0;
    for (const [key, queue] of queues) {
      if (queue.length === 0) continue;
      pending += 1;
      const sep = key.lastIndexOf("|");
      const projectId = key.slice(0, sep);
      const kind = key.slice(sep + 1) as SlotKind;
      drainQueue(projectId, kind).catch((error) => {
        logger.warn("[pool-gate] Queue drain tick failed", error);
      });
    }
    if (pending === 0 && drainTicker) {
      clearInterval(drainTicker);
      drainTicker = null;
    }
  }, DRAIN_TICK_MS);
  (drainTicker as any)?.unref?.();
}

/** Capacidad Fase 2: los contadores son genéricos — "conc" (trabajo) y "live" (vivas). */
type SlotKind = "conc" | "live";

function slotCount(s: ProjectState, kind: SlotKind): number {
  return kind === "live" ? s.live : s.concurrency;
}
function bumpSlot(s: ProjectState, kind: SlotKind, delta: number): void {
  if (kind === "live") s.live = Math.max(0, s.live + delta);
  else s.concurrency = Math.max(0, s.concurrency + delta);
}

async function tryAcquireSlot(
  projectId: string,
  config: ProjectConfig,
  kind: SlotKind = "conc",
  limitOverride?: number,
): Promise<boolean> {
  const maxConc = limitOverride ?? config.max_concurrency;
  if (maxConc <= 0) return false;

  const s = getState(projectId);
  const redis = redisClient.getClient();

  if (!redis) {
    if (slotCount(s, kind) >= maxConc) return false;
    bumpSlot(s, kind, 1);
    return true;
  }

  if (gateBreakerOpen()) {
    return acquireDegraded(s, kind, maxConc);
  }

  try {
    const raw = await withGateRedis("acquire", () => redis.eval(
      ACQUIRE_LUA,
      1,
      `poolgate:${kind}:${safeKeyPart(projectId)}`,
      String(maxConc),
      String(CONC_TTL_SECONDS),
    )) as [number, number];

    if (Number(raw[0]) !== 1) return false;

    bumpSlot(s, kind, 1);
    return true;
  } catch {
    return acquireDegraded(s, kind, maxConc);
  }
}

/**
 * Admisión con el gate de Redis caído: los límites pasan a ser POR POD (el
 * peor caso de sobre-admisión es límite × réplicas durante la degradación,
 * que los TTL de 60 s corrigen al volver Redis). Con fail-open desactivado
 * se conserva el cierre estricto de siempre.
 */
function acquireDegraded(s: ProjectState, kind: SlotKind, maxConc: number): boolean {
  if (!shouldFailOpen()) {
    throw new Error("Concurrency gate temporarily unavailable");
  }
  if (slotCount(s, kind) >= maxConc) return false;
  bumpSlot(s, kind, 1);
  return true;
}

async function drainQueue(projectId: string, kind: SlotKind = "conc"): Promise<void> {
  const key = `${projectId}|${kind}`;
  const queue = queues.get(key);
  if (!queue || queue.length === 0) return;
  if (draining.has(key)) return;
  draining.add(key);

  try {
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.settled) continue;

      const limit = next.limitOverride ?? next.config.max_concurrency;
      if (Date.now() > next.deadline) {
        reportQueuedFailure(next);
        settleEntry(next);
        next.reject(new ConcurrencyQueueTimeoutError(next.waitMs, projectId, limit));
        continue;
      }

      let acquired: boolean;
      const admissionProbeStartedAt = Date.now();
      try {
        acquired = await tryAcquireSlot(projectId, next.config, kind, next.limitOverride);
      } catch (error) {
        reportQueuedFailure(next);
        settleEntry(next);
        next.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }

      // Mientras pedíamos plaza pudo vencer su temporizador o abortar su
      // llamante: la entrada ya está liquidada y la plaza no la quiere nadie.
      if (next.settled) {
        if (acquired) void releaseSlot(projectId, kind);
        continue;
      }

      if (!acquired) {
        queue.unshift(next);
        return;
      }

      const acquiredAt = Date.now();
      reportAcquireMetrics(next.onMetrics, {
        queueWaitMs: acquiredAt - next.enqueuedAt,
        admitLatencyMs: acquiredAt - admissionProbeStartedAt,
        queued: true,
      });
      settleEntry(next);
      next.resolve();
    }
  } finally {
    draining.delete(key);
  }
}

/**
 * First admission probe bounded by the caller's signal and absolute deadline
 * (strict mode). If we give up while the probe is in flight and it later grants
 * a slot, that slot is released exactly once: the release handler is attached
 * before the settle handler, and only one of "gave up" / "returned the grant"
 * can happen.
 */
function probeWithinDeadline(
  projectId: string,
  config: ProjectConfig,
  kind: SlotKind,
  limit: number,
  signal: AbortSignal | undefined,
  deadlineAt: number,
  startedAt: number,
): Promise<boolean> {
  const pending = tryAcquireSlot(projectId, config, kind, limit);
  let gaveUp = false;
  pending.then((granted) => {
    if (granted && gaveUp) {
      void releaseSlot(projectId, kind).catch((error) => {
        logger.warn("[pool-gate] Releasing a late probe grant failed", error);
      });
    }
  }, () => {});

  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const giveUp = (error: Error) => {
      if (settled) return;
      settled = true;
      gaveUp = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => giveUp(new ConcurrencyQueueAbortedError(Date.now() - startedAt, signal?.reason));
    const timer = setTimeout(
      () => giveUp(new ConcurrencyQueueTimeoutError(Date.now() - startedAt, projectId, limit)),
      Math.max(0, deadlineAt - Date.now()),
    );
    (timer as any)?.unref?.();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    pending.then(
      (granted) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(granted);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Acquire a concurrency slot, waiting in a priority queue if all slots are busy.
 * Returns true only if a slot was actually acquired. Throws if queue is full,
 * timed out, or the Redis-backed gate is unavailable.
 */
async function acquireSlotQueued(
  projectId: string,
  config: ProjectConfig,
  kind: SlotKind,
  limit: number,
  waitMsRequested?: number,
  signal?: AbortSignal,
  onMetrics?: (metrics: GateAcquireMetrics) => void,
  deadlineAt?: number,
): Promise<boolean> {
  if (!isPoolMode()) return false;
  if (limit <= 0) return false;
  if (signal?.aborted) throw new ConcurrencyQueueAbortedError(0, signal.reason);
  // Strict mode (only when the caller passes an ABSOLUTE deadline): the first
  // probe also honours signal/deadline, a grant that lands after giving up is
  // released exactly once, cancellation is re-checked before queueing and the
  // queue budget ends at `deadlineAt` (no 250 ms floor, not restarted after the
  // probe). Callers without `deadlineAt` keep the historical behaviour.
  const strict = deadlineAt !== undefined;
  const startedAt = Date.now();

  const queueKey = `${projectId}|${kind}`;
  let queue = queues.get(queueKey);
  if (!queue) {
    queue = [];
    queues.set(queueKey, queue);
  }

  // Sin adelantar (DYP-345): si ya hay alguien esperando por esta clave, el
  // recién llegado se pone detrás en vez de pedir la plaza directo a Redis.
  // Antes, un hermano posterior entraba en 1 s mientras el primero agotaba 90.
  if (queue.length === 0) {
    const admissionProbeStartedAt = Date.now();
    const granted = strict
      ? await probeWithinDeadline(projectId, config, kind, limit, signal, deadlineAt!, startedAt)
      : await tryAcquireSlot(projectId, config, kind, limit);
    if (granted) {
      const acquiredAt = Date.now();
      reportAcquireMetrics(onMetrics, {
        queueWaitMs: acquiredAt - admissionProbeStartedAt,
        admitLatencyMs: acquiredAt - admissionProbeStartedAt,
        queued: false,
      });
      return true;
    }
  }

  if (strict) {
    if (signal?.aborted) throw new ConcurrencyQueueAbortedError(Date.now() - startedAt, signal.reason);
    if (Date.now() >= deadlineAt!) throw new ConcurrencyQueueTimeoutError(Date.now() - startedAt, projectId, limit);
  }

  const maxQueue = Math.max(5, limit * 5);
  if (queue.length >= maxQueue) {
    throw new ConcurrencyQueueFullError(maxQueue);
  }

  return new Promise<boolean>((resolve, reject) => {
    const waitMs = strict
      ? Math.max(1, deadlineAt! - Date.now())
      : Math.max(250, waitMsRequested ?? queueWaitMsFor(config));
    const enqueuedAt = Date.now();
    const entry: QueuedRequest = {
      resolve: () => resolve(true),
      reject,
      config,
      priority: config.plan_priority,
      enqueuedAt,
      waitMs,
      deadline: enqueuedAt + waitMs,
      limitOverride: limit,
      settled: false,
      onMetrics,
    };

    let i = 0;
    while (i < queue!.length && queue![i].priority >= entry.priority) i++;
    queue!.splice(i, 0, entry);

    const timer = setTimeout(() => {
      if (entry.settled) return;
      removeFromQueue(queue!, entry);
      reportQueuedFailure(entry);
      settleEntry(entry);
      reject(new ConcurrencyQueueTimeoutError(waitMs, projectId, limit));
    }, waitMs);
    (timer as any)?.unref?.();
    entry.timer = timer;

    if (signal) {
      const onAbort = () => {
        if (entry.settled) return;
        removeFromQueue(queue!, entry);
        reportQueuedFailure(entry);
        settleEntry(entry);
        reject(new ConcurrencyQueueAbortedError(Date.now() - enqueuedAt, signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.detachAbort = () => signal.removeEventListener("abort", onAbort);
    }

    // Si había cola y la plaza ya está libre (la soltó otro pod), que la coja
    // la cabeza ahora y no en el próximo tick; el tick cubre lo que venga después.
    ensureDrainTicker();
    void drainQueue(projectId, kind).catch((error) => {
      logger.warn("[pool-gate] Queue drain on enqueue failed", error);
    });
  });
}

function boundedWaitMs(config: ProjectConfig, options?: GateAcquireOptions): number | undefined {
  const budget = queueWaitMsFor(config);
  if (options?.maxWaitMs == null) return undefined;
  return Math.min(Math.max(options.maxWaitMs, 250), budget);
}

export async function acquireGate(
  projectId: string,
  config: ProjectConfig,
  options?: GateAcquireOptions,
): Promise<boolean> {
  return acquireSlotQueued(
    projectId,
    config,
    "conc",
    config.max_concurrency,
    boundedWaitMs(config, options),
    options?.signal,
    options?.onMetrics,
  );
}

/** Capacidad Fase 2 · admisión por VIVAS (modo enforce): límite alto y barato. */
export function liveLimitFor(config: ProjectConfig, multiplier: number): number {
  return Math.max(config.max_concurrency, Math.floor(config.max_concurrency * multiplier));
}

export async function acquireLiveGate(
  projectId: string,
  config: ProjectConfig,
  multiplier: number,
  options?: GateAcquireOptions,
): Promise<boolean> {
  return acquireSlotQueued(
    projectId,
    config,
    "live",
    liveLimitFor(config, multiplier),
    boundedWaitMs(config, options),
    options?.signal,
    options?.onMetrics,
  );
}

export async function releaseLiveGate(projectId: string): Promise<void> {
  return releaseSlot(projectId, "live");
}

/**
 * Capacidad Fase 2 · hueco de TRABAJO (modo enforce). Reusa la clave y el
 * límite históricos (`poolgate:conc`, max_concurrency): así el total que ya
 * exporta /metrics —y que mira KEDA— pasa a significar «trabajando» sin tocar
 * el manifiesto. `maxWaitMs` viene acotado por el tiempo RESTANTE de la
 * operación: retomar un hueco jamás espera más de lo que la operación tiene.
 */
export async function acquireWorkSlot(
  projectId: string,
  config: ProjectConfig,
  maxWaitMs: number,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<boolean> {
  return acquireSlotQueued(projectId, config, "conc", config.max_concurrency, maxWaitMs, signal, undefined, deadlineAt);
}

export async function releaseWorkSlot(projectId: string): Promise<void> {
  return releaseSlot(projectId, "conc");
}

/** Contador sombra de trabajo: solo mide (INCR/DECR sin límite), nunca bloquea. */
export async function shadowWorkDelta(projectId: string, delta: 1 | -1): Promise<number> {
  const s = getState(projectId);
  s.shadowWork = Math.max(0, s.shadowWork + delta);
  const redis = redisClient.getClient();
  if (!redis || gateBreakerOpen()) return s.shadowWork;
  try {
    // Con timeout: un Redis COLGADO (no errando) dejaría este await — y el
    // yield de los nodos en modo shadow — esperando indefinidamente.
    return await withGateRedis("shadow", async () => {
      const key = `poolgate:workshadow:${safeKeyPart(projectId)}`;
      const value = delta === 1 ? await redis.incr(key) : await redis.decr(key);
      await redis.expire(key, CONC_TTL_SECONDS);
      if (Number(value) < 0) await redis.set(key, "0", "EX", CONC_TTL_SECONDS);
      return Math.max(0, Number(value));
    });
  } catch {
    return s.shadowWork; // sombra: jamás molesta al camino caliente
  }
}

/**
 * Release a concurrency slot and process the next queued request.
 */
export async function releaseGate(projectId: string): Promise<void> {
  return releaseSlot(projectId, "conc");
}

async function releaseSlot(projectId: string, kind: SlotKind): Promise<void> {
  if (!isPoolMode()) return;

  const s = state.get(projectId);
  if (s) {
    bumpSlot(s, kind, -1);
  }

  const redis = redisClient.getClient();
  if (redis && !gateBreakerOpen()) {
    try {
      await withGateRedis("release", () =>
        redis.eval(RELEASE_LUA, 1, `poolgate:${kind}:${safeKeyPart(projectId)}`, String(CONC_TTL_SECONDS)),
      );
    } catch (error) {
      // El TTL de 60 s recoge lo que este DECR no pudo soltar.
      logger.warn("[pool-gate] Redis concurrency release failed", error);
    }
  }

  drainQueue(projectId, kind).catch((error) => {
    logger.warn("[pool-gate] Queue drain failed", error);
  });
}

/**
 * Stats for health endpoint.
 */
export function getGateStats() {
  let activeProjects = 0;
  let activeRpsProjects = 0;
  let activeConcurrencyProjects = 0;
  let totalRps = 0;
  let totalConcurrency = 0;
  let totalLive = 0;
  let totalShadowWork = 0;
  // Visibilidad de la cola (DYP-345): cuántos esperan plaza y en cuántos proyectos.
  let totalQueued = 0;
  let queuedProjects = 0;
  for (const [, queue] of queues) {
    if (queue.length === 0) continue;
    totalQueued += queue.length;
    queuedProjects += 1;
  }

  for (const [, s] of state) {
    if (s.concurrency > 0 || s.live > 0 || s.shadowWork > 0 || (Date.now() < s.rps.resetAt && s.rps.count > 0)) {
      activeProjects += 1;
      totalRps += s.rps.count;
      totalConcurrency += s.concurrency;
      totalLive += s.live;
      totalShadowWork += s.shadowWork;
      if (s.rps.count > 0) activeRpsProjects += 1;
      if (s.concurrency > 0) activeConcurrencyProjects += 1;
    }
  }

  return {
    activeProjects,
    activeRpsProjects,
    activeConcurrencyProjects,
    totalRps,
    // En off/shadow = admisiones (como siempre); en enforce, los nodos toman
    // esta misma clave, así que pasa a significar «trabajando» — y KEDA escala
    // por trabajo sin tocar el manifiesto.
    totalConcurrency,
    totalLive,
    totalShadowWork,
    totalQueued,
    queuedProjects,
    // Salud del gate (issue #91): visible en /health para alertar sin logs.
    gateDegraded: gateDegradedSince !== null,
    gateBreakerOpen: gateBreakerOpen(),
    gateRedisFailures,
  };
}
