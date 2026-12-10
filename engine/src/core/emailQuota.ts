import { redisClient } from "./redis";
import { logger } from "./logger";

/**
 * emailQuota — atomic monthly send counter for DYPAI-managed email (the
 * `dypai_mail` node). Unlike storage quota (a slow-changing value the Python
 * scanner publishes every ~120s), email is an incrementing counter that must be
 * accurate per send, so we gate with an atomic check-and-increment in Redis
 * instead of reading a cached boolean flag.
 *
 * Scope is the ORGANIZATION (plans are org-level): all of an org's projects
 * share one counter, so the org-level allowance is enforced across projects.
 * Falls back to the project id in dedicated mode (no org).
 *
 * Key:  email_usage:{scopeId}:{YYYY-MM}  (calendar month, TTL ~35 days)
 * Limit comes from the plan via ProjectConfig.email_monthly_limit.
 *
 * Conventions:
 * - limit <= 0  → unlimited (dedicated mode / pre-migration / paid uncapped).
 * - Fail-open: if Redis is unavailable or errors, the send is allowed. The
 *   durable billing truth is the Postgres ledger written on success, not this
 *   counter, so a Redis outage never blocks a customer's email.
 * - The increment is pre-emptive (before the send) so concurrent bursts can't
 *   race past the limit. If the provider call then fails, the caller invokes
 *   release() to give the reserved slot back (best-effort compensation).
 */

const TTL_MS = 35 * 24 * 60 * 60 * 1000; // ~35 days — outlives any calendar month

// Returns {allowed, current, ttl}. Increments only when under the limit, and
// sets the TTL just once (when the key is first created this month).
const EMAIL_QUOTA_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', key) or '0')
if current >= limit then
  return {0, current, redis.call('PTTL', key)}
end
current = redis.call('INCR', key)
if current == 1 then
  redis.call('PEXPIRE', key, ttl)
end
return {1, current, redis.call('PTTL', key)}
`;

// Idempotent variant used by dypai_mail: reserves one send for a send key and
// records that reservation in the SAME atomic step, so the marker always means
// "a slot is reserved for this key" — there is no window where a marker exists
// without a reservation (or a reservation without a marker), and concurrent
// attempts with the same key cannot both reserve nor skip the gate before the
// first one is decided.
//   KEYS[1] = email_send:{sendKey}:quota   (marker)
//   KEYS[2] = email_usage:{scopeId}:{YYYY-MM} (monthly counter)
//   ARGV[1] = limit (<= 0 → unlimited, no counter)
//   ARGV[2] = counter TTL (ms), ARGV[3] = marker TTL (s)
// Returns {status, current}: status 1 = reserved now, 2 = already reserved
// for this key (reuse), 0 = limit reached (nothing written).
export const EMAIL_SEND_RESERVE_LUA = `
local marker = KEYS[1]
local counter = KEYS[2]
if redis.call('EXISTS', marker) == 1 then
  return {2, -1}
end
local limit = tonumber(ARGV[1])
local current = -1
local counted = ''
if limit > 0 then
  current = tonumber(redis.call('GET', counter) or '0')
  if current >= limit then
    return {0, current}
  end
  current = redis.call('INCR', counter)
  if current == 1 then
    redis.call('PEXPIRE', counter, tonumber(ARGV[2]))
  end
  counted = counter
end
redis.call('SET', marker, 'reserved|' .. counted, 'EX', tonumber(ARGV[3]))
return {1, current}
`;

// Marker states: `reserved|<counter key>` (slot taken, outcome unknown) and
// `sent|<counter key>|<provider message id>` (the provider accepted it).
// Only a `reserved` marker can be compensated; `sent` is final.

// Undo a reservation (definitive rejection, nothing sent). Atomic and guarded:
// only the holder of the per-key send lock may do it, and only while the
// marker is still `reserved`. The slot is given back only to the counter it
// was taken from (a reservation from a previous month is just forgotten).
//   KEYS[1] = marker, KEYS[2] = current counter, KEYS[3] = send lock
//   ARGV[1] = lock token
// Returns 1 released, 0 nothing to release (absent or `sent`), -1 lock not held.
export const EMAIL_SEND_RELEASE_LUA = `
if redis.call('GET', KEYS[3]) ~= ARGV[1] then
  return -1
end
local value = redis.call('GET', KEYS[1])
if not value or string.sub(value, 1, 9) ~= 'reserved|' then
  return 0
end
redis.call('DEL', KEYS[1])
local counted = string.sub(value, 10)
if counted ~= '' and counted == KEYS[2] then
  local c = tonumber(redis.call('GET', KEYS[2]) or '0')
  if c > 0 then
    redis.call('DECR', KEYS[2])
  end
end
return 1
`;

// Record that the provider accepted the send: `reserved|c` → `sent|c|<id>`,
// keeping the marker's remaining TTL. A `sent` marker is never compensated.
//   KEYS[1] = marker; ARGV[1] = provider message id
export const EMAIL_SEND_MARK_SENT_LUA = `
local value = redis.call('GET', KEYS[1])
if not value or string.sub(value, 1, 9) ~= 'reserved|' then
  return 0
end
local ttl = redis.call('PTTL', KEYS[1])
local next = 'sent|' .. string.sub(value, 10) .. '|' .. ARGV[1]
if ttl > 0 then
  redis.call('SET', KEYS[1], next, 'PX', ttl)
else
  redis.call('SET', KEYS[1], next)
end
return 1
`;

// Owner-checked unlock of the per-key send lock.
export const EMAIL_SEND_UNLOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** Lifetime of a send reservation marker: the provider's idempotency window. */
export const SEND_RESERVATION_TTL_SECONDS = 24 * 60 * 60;

/**
 * Default budget for ONE Redis command on the send path. The shared client has
 * no command timeout, and a connected socket that stops answering would
 * otherwise hang the send forever.
 */
export const SEND_REDIS_OP_TIMEOUT_MS = 1_500;

/** Why a Redis step of the send path could not be confirmed in time. */
export type UnconfirmedReason = "timeout" | "aborted";

export interface SendReservation {
  allowed: boolean;
  /** Count after this attempt, or -1 when unlimited / unknown / reused. */
  current: number;
  limit: number;
  /** An earlier attempt with the same send key already holds the reservation. */
  reused: boolean;
  /** The reservation is recorded in Redis (false when failing open). */
  tracked: boolean;
  /**
   * Set when Redis did not answer in time (or the send was cancelled): the
   * outcome is unknown, so the caller must not send. If a lock token was
   * given, its release is handed over to the late-answer cleanup.
   */
  unconfirmed?: UnconfirmedReason;
}

export interface SendRedisOptions {
  /** Budget for each Redis command (default SEND_REDIS_OP_TIMEOUT_MS). */
  opTimeoutMs?: number;
  abortSignal?: AbortSignal;
}

export interface ReserveForSendOptions extends SendRedisOptions {
  /**
   * Token of the send lock held by the caller. If the reservation answer
   * arrives too late, the cleanup releases the reservation with it and then
   * unlocks; the caller must NOT unlock in that case.
   */
  lockToken?: string;
}

export function sendReservationKey(sendKey: string): string {
  return `email_send:${sendKey}:quota`;
}

export function sendLockKey(sendKey: string): string {
  return `email_send:${sendKey}:lock`;
}

export type SendLockResult =
  | { status: "acquired"; token: string }
  /** Another attempt with the same key holds the lock past the wait budget. */
  | { status: "busy" }
  /** Redis did not answer in time, or the send was cancelled while waiting. */
  | { status: UnconfirmedReason }
  /** Redis unavailable: proceed without serialization (fail-open). */
  | { status: "unavailable" };

export interface SendLockOptions extends SendRedisOptions {
  /** Lock lifetime; must exceed the whole provider call (deadline included). */
  ttlMs: number;
  /** How long to wait for a concurrent attempt to finish. */
  waitMs: number;
  pollMs?: number;
}

type Raced<T> =
  | { ok: true; value: T }
  | { ok: false; reason: UnconfirmedReason; late: Promise<T> };

/**
 * Race one Redis command against its own short budget and the caller's abort
 * signal. On loss, the still-pending command is returned as `late` so the
 * caller can undo whatever it grants if it lands afterwards. Command errors
 * are propagated (callers fail open on them, as before).
 */
async function raceRedis<T>(op: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<Raced<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const lost = new Promise<UnconfirmedReason>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs));
    if (signal) {
      if (signal.aborted) resolve("aborted");
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    const winner = await Promise.race([
      op.then((value) => ({ ok: true as const, value })),
      lost.then((reason) => ({ ok: false as const, reason })),
    ]);
    if (winner.ok) return winner;
    // Keep the late promise from surfacing as an unhandled rejection.
    op.catch(() => {});
    return { ok: false, reason: winner.reason, late: op };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => resolve(true), ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(false); }, { once: true });
  });
}

export interface EmailQuotaResult {
  allowed: boolean;
  /** Current count after this attempt, or -1 when unlimited / unknown. */
  current: number;
  /** The monthly limit checked against (0 = unlimited). */
  limit: number;
}

/** Current month bucket, e.g. "2026-05". */
function currentPeriod(): string {
  return new Date().toISOString().slice(0, 7);
}

export class EmailQuotaManager {
  private static instance: EmailQuotaManager;

  private constructor() {}

  public static getInstance(): EmailQuotaManager {
    if (!EmailQuotaManager.instance) {
      EmailQuotaManager.instance = new EmailQuotaManager();
    }
    return EmailQuotaManager.instance;
  }

  /**
   * Atomically reserve one send for the scope (organization) this month.
   * Returns `allowed: false` only when the limit is positive AND already reached.
   */
  public async checkAndIncrement(scopeId: string, limit: number): Promise<EmailQuotaResult> {
    // Unlimited: no gate, no Redis round-trip. Billing is tracked in the ledger.
    if (!limit || limit <= 0) {
      return { allowed: true, current: -1, limit: 0 };
    }

    const redis = redisClient.getClient();
    if (!redis) {
      return { allowed: true, current: -1, limit }; // fail-open
    }

    const key = `email_usage:${scopeId}:${currentPeriod()}`;
    try {
      const raw = (await redis.eval(
        EMAIL_QUOTA_LUA,
        1,
        key,
        String(limit),
        String(TTL_MS),
      )) as [number, number, number];
      return {
        allowed: Number(raw[0]) === 1,
        current: Number(raw[1]) || 0,
        limit,
      };
    } catch (error) {
      logger.error("EmailQuotaManager: Redis check failed", error);
      return { allowed: true, current: -1, limit }; // fail-open
    }
  }

  /**
   * Give back one reserved send (compensation when the provider call fails after
   * checkAndIncrement reserved a slot). Guarded so the counter never goes below 0.
   * Best-effort: a failure here just leaves the slot consumed.
   */
  public async release(scopeId: string): Promise<void> {
    const redis = redisClient.getClient();
    if (!redis) return;
    try {
      await redis.eval(
        "local c = tonumber(redis.call('GET', KEYS[1]) or '0'); if c > 0 then return redis.call('DECR', KEYS[1]) end; return c",
        1,
        `email_usage:${scopeId}:${currentPeriod()}`,
      );
    } catch (error) {
      logger.error("EmailQuotaManager: release failed", error);
    }
  }

  /**
   * Reserve one send for `sendKey` atomically (see EMAIL_SEND_RESERVE_LUA). A
   * retry with the same key reuses the existing reservation and is allowed
   * even if the limit was reached in between. Fail-open like
   * checkAndIncrement when Redis is unavailable or errors; when Redis does
   * not answer in time the result is `unconfirmed` and nothing may be sent.
   */
  public async reserveForSend(
    scopeId: string,
    limit: number,
    sendKey: string,
    options: ReserveForSendOptions = {},
  ): Promise<SendReservation> {
    const effectiveLimit = !limit || limit <= 0 ? 0 : limit;
    const unconfirmed = (reason: UnconfirmedReason): SendReservation => ({
      allowed: false, current: -1, limit: effectiveLimit, reused: false, tracked: false, unconfirmed: reason,
    });
    if (options.abortSignal?.aborted) {
      if (options.lockToken) void this.releaseSendLock(sendKey, options.lockToken, options);
      return unconfirmed("aborted");
    }
    const redis = redisClient.getClient();
    if (!redis) {
      return { allowed: true, current: -1, limit: effectiveLimit, reused: false, tracked: false };
    }
    const counterKey = `email_usage:${scopeId}:${currentPeriod()}`;
    try {
      const raced = await raceRedis(
        redis.eval(
          EMAIL_SEND_RESERVE_LUA,
          2,
          sendReservationKey(sendKey),
          counterKey,
          String(effectiveLimit),
          String(TTL_MS),
          String(SEND_RESERVATION_TTL_SECONDS),
        ) as Promise<[number, number]>,
        options.opTimeoutMs ?? SEND_REDIS_OP_TIMEOUT_MS,
        options.abortSignal,
      );
      if (!raced.ok) {
        logger.warn(`EmailQuotaManager: send reservation not confirmed (${raced.reason})`);
        const lockToken = options.lockToken;
        // If the reservation lands later, undo it while still holding the
        // lock, then unlock. With no lock (fail-open) a late reservation is
        // left for a retry to reuse (conservative).
        void raced.late
          .then(async (raw) => {
            if (lockToken && Number(raw?.[0]) === 1) {
              await this.releaseForSend(scopeId, sendKey, lockToken, { opTimeoutMs: options.opTimeoutMs });
            }
          })
          .catch(() => {})
          .finally(() => {
            if (lockToken) void this.releaseSendLock(sendKey, lockToken, { opTimeoutMs: options.opTimeoutMs });
          });
        return unconfirmed(raced.reason);
      }
      const status = Number(raced.value[0]);
      const current = Number(raced.value[1]);
      return {
        allowed: status !== 0,
        current: Number.isFinite(current) ? current : -1,
        limit: effectiveLimit,
        reused: status === 2,
        tracked: status !== 0,
      };
    } catch (error) {
      logger.error("EmailQuotaManager: send reservation failed", error);
      return { allowed: true, current: -1, limit: effectiveLimit, reused: false, tracked: false };
    }
  }

  /**
   * Serialize sends per identity: SET NX with an owner token and a TTL that
   * outlives the provider call. Waits (bounded) while another attempt with
   * the same key holds it. Each SET has its own short budget and observes the
   * abort signal; a lock granted after we gave up is released by its token.
   * Fail-open (`unavailable`) only when Redis is absent or errors.
   */
  public async acquireSendLock(sendKey: string, options: SendLockOptions): Promise<SendLockResult> {
    const redis = redisClient.getClient();
    if (!redis) return { status: "unavailable" };
    const token = crypto.randomUUID();
    const deadline = Date.now() + Math.max(0, options.waitMs);
    const pollMs = options.pollMs ?? 100;
    const opTimeoutMs = options.opTimeoutMs ?? SEND_REDIS_OP_TIMEOUT_MS;
    try {
      for (;;) {
        if (options.abortSignal?.aborted) return { status: "aborted" };
        const raced = await raceRedis(
          redis.set(sendLockKey(sendKey), token, "PX", options.ttlMs, "NX"),
          opTimeoutMs,
          options.abortSignal,
        );
        if (!raced.ok) {
          logger.warn(`EmailQuotaManager: send lock not confirmed (${raced.reason})`);
          void raced.late
            .then((res) => {
              if (res === "OK") return this.releaseSendLock(sendKey, token, { opTimeoutMs });
            })
            .catch(() => {});
          return { status: raced.reason };
        }
        if (raced.value === "OK") return { status: "acquired", token };
        if (Date.now() + pollMs > deadline) return { status: "busy" };
        if (!(await sleep(pollMs, options.abortSignal))) return { status: "aborted" };
      }
    } catch (error) {
      logger.error("EmailQuotaManager: send lock failed", error);
      return { status: "unavailable" };
    }
  }

  /** Owner-checked unlock. Bounded best-effort: never blocks the caller for long. */
  public async releaseSendLock(sendKey: string, token: string, options: SendRedisOptions = {}): Promise<void> {
    await this.boundedEval("send unlock", options, EMAIL_SEND_UNLOCK_LUA, 1, sendLockKey(sendKey), token);
  }

  /** Mark the reservation of `sendKey` as sent (final, never compensated). Bounded best-effort. */
  public async markSendSent(sendKey: string, providerMessageId: string, options: SendRedisOptions = {}): Promise<void> {
    await this.boundedEval(
      "mark sent",
      options,
      EMAIL_SEND_MARK_SENT_LUA,
      1,
      sendReservationKey(sendKey),
      providerMessageId || "unknown",
    );
  }

  /**
   * Undo the reservation of `sendKey` after a definitive rejection where
   * nothing was sent. Only effective while the caller holds the send lock
   * (`lockToken`) and the marker is still `reserved`. Bounded best-effort.
   */
  public async releaseForSend(
    scopeId: string,
    sendKey: string,
    lockToken: string,
    options: SendRedisOptions = {},
  ): Promise<void> {
    await this.boundedEval(
      "send release",
      options,
      EMAIL_SEND_RELEASE_LUA,
      3,
      sendReservationKey(sendKey),
      `email_usage:${scopeId}:${currentPeriod()}`,
      sendLockKey(sendKey),
      lockToken,
    );
  }

  /**
   * Run a best-effort script with its own budget. The abort signal is NOT
   * observed here on purpose: these steps clean up or record an outcome that
   * already happened, so cancellation must not skip them — only the budget
   * bounds them. A late answer is simply ignored (the scripts are idempotent).
   */
  private async boundedEval(label: string, options: SendRedisOptions, script: string, numKeys: number, ...args: string[]): Promise<void> {
    const redis = redisClient.getClient();
    if (!redis) return;
    try {
      const raced = await raceRedis(
        redis.eval(script, numKeys, ...args) as Promise<unknown>,
        options.opTimeoutMs ?? SEND_REDIS_OP_TIMEOUT_MS,
      );
      if (!raced.ok) logger.warn(`EmailQuotaManager: ${label} not confirmed (${raced.reason}); continuing`);
    } catch (error) {
      logger.error(`EmailQuotaManager: ${label} failed`, error);
    }
  }

  /** Read-only current usage for the month (e.g. for a fast in-app counter). */
  public async getUsage(scopeId: string): Promise<number> {
    const redis = redisClient.getClient();
    if (!redis) return 0;
    try {
      const val = await redis.get(`email_usage:${scopeId}:${currentPeriod()}`);
      return Number(val) || 0;
    } catch (error) {
      logger.error("EmailQuotaManager: Redis read failed", error);
      return 0;
    }
  }
}

export const emailQuotaManager = EmailQuotaManager.getInstance();
export default emailQuotaManager;
