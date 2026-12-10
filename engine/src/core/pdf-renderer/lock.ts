/**
 * HM-971 — per-document lock (Redis `SET NX PX` + token-checked renew/unlock).
 *
 * The lock only reduces duplicate work between concurrent creators of the same
 * document key. Correctness does NOT depend on it: every attempt uploads to its
 * own immutable object and the winner is fixed by the `pdf_documents` insert
 * (`ON CONFLICT DO NOTHING`), so a creator whose lease silently expired can never
 * replace the winner.
 */

import { pdfErrors } from "./errors";
import { keepLease, type LeaseHandle } from "./lease";
import { jitter, sleep, type PdfOperation } from "./operation";
import { engineRedisProvider, runRedis, type PdfRedisProvider } from "./redis";

export interface DocumentLockStore {
  tryLock(key: string, token: string, ttlMs: number): Promise<boolean>;
  renew(key: string, token: string, ttlMs: number): Promise<boolean>;
  /** Idempotent; only deletes when still owned by `token`. */
  unlock(key: string, token: string): Promise<void>;
}

export const documentLockKey = (projectId: string, docKey: string) => `pdf:lock:${projectId}:${docKey}`;

const ACQUIRE_LUA = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', tonumber(ARGV[2])) then return 1 end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
  return 1
end
return 0
`;

const RENEW_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
  return 1
end
return 0
`;

const UNLOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

export class RedisDocumentLockStore implements DocumentLockStore {
  constructor(private readonly provider: PdfRedisProvider = engineRedisProvider) {}

  async tryLock(key: string, token: string, ttlMs: number): Promise<boolean> {
    const result = await runRedis(this.provider, (client) => client.eval(ACQUIRE_LUA, 1, key, token, ttlMs));
    return Number(result) === 1;
  }

  async renew(key: string, token: string, ttlMs: number): Promise<boolean> {
    const result = await runRedis(this.provider, (client) => client.eval(RENEW_LUA, 1, key, token, ttlMs));
    return Number(result) === 1;
  }

  async unlock(key: string, token: string): Promise<void> {
    await runRedis(this.provider, (client) => client.eval(UNLOCK_LUA, 1, key, token));
  }
}

export class InMemoryDocumentLockStore implements DocumentLockStore {
  private readonly locks = new Map<string, { token: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string) {
    const entry = this.locks.get(key);
    if (entry && entry.expiresAt <= this.now()) {
      this.locks.delete(key);
      return undefined;
    }
    return entry;
  }

  async tryLock(key: string, token: string, ttlMs: number): Promise<boolean> {
    const entry = this.live(key);
    if (entry && entry.token !== token) return false;
    this.locks.set(key, { token, expiresAt: this.now() + ttlMs });
    return true;
  }

  async renew(key: string, token: string, ttlMs: number): Promise<boolean> {
    const entry = this.live(key);
    if (!entry || entry.token !== token) return false;
    entry.expiresAt = this.now() + ttlMs;
    return true;
  }

  async unlock(key: string, token: string): Promise<void> {
    if (this.live(key)?.token === token) this.locks.delete(key);
  }

  /** Test helper: simulate the lease expiring. */
  expire(key: string): void {
    this.locks.delete(key);
  }

  isLocked(key: string): boolean {
    return Boolean(this.live(key));
  }
}

export async function acquireDocumentLock(
  store: DocumentLockStore,
  args: {
    key: string;
    token: string;
    op: PdfOperation;
    waitMs: number;
    ttlMs: number;
    minRemainingMs: number;
    renewEveryMs?: number;
    now?: () => number;
    random?: () => number;
  },
): Promise<LeaseHandle> {
  const now = args.now ?? Date.now;
  const { op } = args;
  const waitUntil = Math.min(now() + args.waitMs, op.deadlineAt - args.minRemainingMs);
  let delay = 100;

  for (;;) {
    op.throwIfAborted();
    let acquired: boolean;
    try {
      acquired = await store.tryLock(args.key, args.token, args.ttlMs);
    } catch (error) {
      await store.unlock(args.key, args.token).catch(() => {});
      throw error;
    }
    if (acquired) {
      return keepLease({
        label: "document lock",
        ttlMs: args.ttlMs,
        renewEveryMs: args.renewEveryMs,
        renew: () => store.renew(args.key, args.token, args.ttlMs),
        release: () => store.unlock(args.key, args.token),
        now,
        stopOn: op.signal,
      });
    }
    const pause = jitter(delay, delay * 2, args.random);
    if (now() + pause >= waitUntil) throw pdfErrors.busy("document");
    await sleep(pause, op.signal);
    delay = Math.min(delay * 2, 800);
  }
}
