/**
 * HM-970 — admission for managed PDF renders.
 *
 * Two counting semaphores in Redis: per organization (default 2) and global
 * (default 8, ≈ measured renderer capacity). Each reservation has its own id and
 * lives in BOTH sorted sets with score = lease expiry (Redis server clock, so
 * engine pods with skewed clocks agree). Acquire is one atomic script that first
 * evicts expired leases, so a crashed pod only holds capacity for one TTL.
 *
 * - bounded wait (poll with jitter) ⇒ PDF_BUSY when no slot frees up in time;
 * - lease renewed every TTL/3 while the work lasts; lost lease ⇒ abort;
 * - idempotent release in `finally`;
 * - Redis missing/slow/erroring ⇒ PDF_UNAVAILABLE (fail-closed).
 */

import { randomUUID } from "node:crypto";
import { pdfErrors } from "./errors";
import { keepLease, type LeaseHandle } from "./lease";
import { jitter, sleep, type PdfOperation } from "./operation";
import { engineRedisProvider, runRedis, type PdfRedisProvider } from "./redis";

export type AcquireOutcome = "acquired" | "org_busy" | "global_busy";

export interface AdmissionSlotRequest {
  orgId: string;
  reservationId: string;
  orgLimit: number;
  globalLimit: number;
  ttlMs: number;
}

export interface AdmissionStore {
  tryAcquire(request: AdmissionSlotRequest): Promise<AcquireOutcome>;
  /** True while this reservation is still held (and its expiry was extended). */
  renew(orgId: string, reservationId: string, ttlMs: number): Promise<boolean>;
  /** Idempotent. */
  release(orgId: string, reservationId: string): Promise<void>;
}

// Hash tag keeps both keys in one slot should Redis ever run as a cluster.
export const admissionKeys = (orgId: string) => ({
  org: `pdf:{admission}:org:${orgId}`,
  global: "pdf:{admission}:global",
});

const NOW_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

// KEYS: org, global · ARGV: id, orgLimit, globalLimit, ttlMs
const ACQUIRE_LUA = `${NOW_LUA}
local ttl = tonumber(ARGV[4])
local exp = now + ttl
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
local held = redis.call('ZSCORE', KEYS[1], ARGV[1]) and redis.call('ZSCORE', KEYS[2], ARGV[1])
if not held then
  if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
  if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[3]) then return -1 end
end
redis.call('ZADD', KEYS[1], exp, ARGV[1])
redis.call('ZADD', KEYS[2], exp, ARGV[1])
redis.call('PEXPIRE', KEYS[1], ttl * 2)
redis.call('PEXPIRE', KEYS[2], ttl * 2)
return 1
`;

// KEYS: org, global · ARGV: id, ttlMs
const RENEW_LUA = `${NOW_LUA}
local ttl = tonumber(ARGV[2])
local a = redis.call('ZSCORE', KEYS[1], ARGV[1])
local b = redis.call('ZSCORE', KEYS[2], ARGV[1])
if (not a) or (not b) or tonumber(a) <= now or tonumber(b) <= now then
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
  return 0
end
redis.call('ZADD', KEYS[1], now + ttl, ARGV[1])
redis.call('ZADD', KEYS[2], now + ttl, ARGV[1])
redis.call('PEXPIRE', KEYS[1], ttl * 2)
redis.call('PEXPIRE', KEYS[2], ttl * 2)
return 1
`;

const RELEASE_LUA = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
`;

export class RedisAdmissionStore implements AdmissionStore {
  constructor(private readonly provider: PdfRedisProvider = engineRedisProvider) {}

  async tryAcquire(request: AdmissionSlotRequest): Promise<AcquireOutcome> {
    const keys = admissionKeys(request.orgId);
    const result = await runRedis(this.provider, (client) => client.eval(
      ACQUIRE_LUA, 2, keys.org, keys.global,
      request.reservationId, request.orgLimit, request.globalLimit, request.ttlMs,
    ));
    const code = Number(result);
    if (code === 1) return "acquired";
    if (code === 0) return "org_busy";
    if (code === -1) return "global_busy";
    throw pdfErrors.unavailable("redis");
  }

  async renew(orgId: string, reservationId: string, ttlMs: number): Promise<boolean> {
    const keys = admissionKeys(orgId);
    const result = await runRedis(this.provider, (client) => client.eval(
      RENEW_LUA, 2, keys.org, keys.global, reservationId, ttlMs,
    ));
    return Number(result) === 1;
  }

  async release(orgId: string, reservationId: string): Promise<void> {
    const keys = admissionKeys(orgId);
    await runRedis(this.provider, (client) => client.eval(
      RELEASE_LUA, 2, keys.org, keys.global, reservationId,
    ));
  }
}

/** Same semantics as the Redis store, in process. For tests and local dev only. */
export class InMemoryAdmissionStore implements AdmissionStore {
  private readonly holders = new Map<string, { orgId: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  private evict(): void {
    const now = this.now();
    for (const [id, holder] of this.holders) if (holder.expiresAt <= now) this.holders.delete(id);
  }

  async tryAcquire(request: AdmissionSlotRequest): Promise<AcquireOutcome> {
    this.evict();
    const existing = this.holders.get(request.reservationId);
    if (!existing) {
      if (this.countOrg(request.orgId) >= request.orgLimit) return "org_busy";
      if (this.holders.size >= request.globalLimit) return "global_busy";
    }
    this.holders.set(request.reservationId, { orgId: request.orgId, expiresAt: this.now() + request.ttlMs });
    return "acquired";
  }

  async renew(_orgId: string, reservationId: string, ttlMs: number): Promise<boolean> {
    this.evict();
    const holder = this.holders.get(reservationId);
    if (!holder) return false;
    holder.expiresAt = this.now() + ttlMs;
    return true;
  }

  async release(_orgId: string, reservationId: string): Promise<void> {
    this.holders.delete(reservationId);
  }

  /** Test helper: simulate the lease expiring / being evicted. */
  expire(reservationId: string): void {
    this.holders.delete(reservationId);
  }

  countOrg(orgId: string): number {
    this.evict();
    let count = 0;
    for (const holder of this.holders.values()) if (holder.orgId === orgId) count += 1;
    return count;
  }

  get size(): number {
    this.evict();
    return this.holders.size;
  }
}

export interface AdmissionSettings {
  orgConcurrency: number;
  globalConcurrency: number;
  admissionWaitMs: number;
  leaseTtlMs: number;
  /** Override the renewal cadence (default TTL/3). Tests only. */
  renewEveryMs?: number;
}

export interface PdfReservation extends LeaseHandle {
  readonly reservationId: string;
}

/**
 * Reserve one org slot + one global slot, waiting at most
 * `admissionWaitMs` (and never past the point where `minRemainingMs` of the
 * operation budget would be left). The caller links `signal` to the operation
 * and must call `release()` in `finally`.
 */
export async function acquirePdfAdmission(
  store: AdmissionStore,
  args: {
    orgId: string;
    op: PdfOperation;
    settings: AdmissionSettings;
    minRemainingMs: number;
    now?: () => number;
    random?: () => number;
  },
): Promise<PdfReservation> {
  const now = args.now ?? Date.now;
  const { settings, op } = args;
  const reservationId = randomUUID();
  const waitUntil = Math.min(now() + settings.admissionWaitMs, op.deadlineAt - args.minRemainingMs);
  let delay = 100;

  for (;;) {
    op.throwIfAborted();
    let outcome: AcquireOutcome;
    try {
      outcome = await store.tryAcquire({
        orgId: args.orgId,
        reservationId,
        orgLimit: settings.orgConcurrency,
        globalLimit: settings.globalConcurrency,
        ttlMs: settings.leaseTtlMs,
      });
    } catch (error) {
      // The script may have run before the timeout fired: give it back.
      await store.release(args.orgId, reservationId).catch(() => {});
      throw error;
    }

    if (outcome === "acquired") {
      const lease = keepLease({
        label: `admission ${args.orgId}`,
        ttlMs: settings.leaseTtlMs,
        renewEveryMs: settings.renewEveryMs,
        renew: () => store.renew(args.orgId, reservationId, settings.leaseTtlMs),
        release: () => store.release(args.orgId, reservationId),
        now,
        stopOn: op.signal,
      });
      return { reservationId, signal: lease.signal, release: lease.release };
    }

    const pause = jitter(delay, delay * 2, args.random);
    if (now() + pause >= waitUntil) {
      throw pdfErrors.busy(outcome === "org_busy" ? "organization" : "global");
    }
    await sleep(pause, op.signal);
    delay = Math.min(delay * 2, 800);
  }
}
