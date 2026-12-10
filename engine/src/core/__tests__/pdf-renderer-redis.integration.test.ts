/**
 * Real-Redis check of the admission and lock Lua scripts. Skipped unless
 * PDF_RENDER_TEST_REDIS_URL points at a DISPOSABLE local Redis, e.g.:
 *
 *   redis-server --port 6390 --save "" --appendonly no &
 *   PDF_RENDER_TEST_REDIS_URL=redis://127.0.0.1:6390 \
 *     bun --no-env-file test ./src/core/__tests__/pdf-renderer-redis.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import Redis from "ioredis";
import {
  admissionKeys,
  documentLockKey,
  RedisAdmissionStore,
  RedisDocumentLockStore,
} from "../pdf-renderer";

const url = process.env.PDF_RENDER_TEST_REDIS_URL;
const local = Boolean(url && /^redis:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?\d*$/.test(url));

describe.skipIf(!local)("pdf admission + lock on real Redis", () => {
  let redis: Redis;
  const org = `org-${crypto.randomUUID()}`;

  beforeAll(async () => {
    redis = new Redis(url!, { maxRetriesPerRequest: 1 });
    await new Promise<void>((resolve) => (redis.status === "ready" ? resolve() : redis.once("ready", () => resolve())));
    await redis.del(admissionKeys(org).org, admissionKeys(org).global);
  });

  afterAll(async () => {
    await redis.del(admissionKeys(org).org, admissionKeys(org).global);
    redis.disconnect();
  });

  it("enforces org/global limits, renews, expires and releases", async () => {
    const store = new RedisAdmissionStore(() => redis as any);
    const req = (id: string, ttlMs = 5_000) => ({ orgId: org, reservationId: id, orgLimit: 2, globalLimit: 3, ttlMs });
    expect(await store.tryAcquire(req("a"))).toBe("acquired");
    expect(await store.tryAcquire(req("a"))).toBe("acquired"); // re-entrant for the same id
    expect(await store.tryAcquire(req("b"))).toBe("acquired");
    expect(await store.tryAcquire(req("c"))).toBe("org_busy");
    expect(await store.tryAcquire({ ...req("x"), orgId: `${org}-other`, globalLimit: 2 })).toBe("global_busy");

    expect(await store.renew(org, "a", 5_000)).toBe(true);
    await store.release(org, "a");
    await store.release(org, "a"); // idempotent
    expect(await store.renew(org, "a", 5_000)).toBe(false);
    expect(await store.tryAcquire(req("c"))).toBe("acquired");

    // An expired lease is evicted by the next acquire and cannot be renewed.
    await store.release(org, "b");
    await store.release(org, "c");
    expect(await store.tryAcquire(req("short", 50))).toBe("acquired");
    await Bun.sleep(120);
    expect(await store.renew(org, "short", 5_000)).toBe(false);
    expect(await redis.zcard(admissionKeys(org).org)).toBe(0);
  });

  it("locks are token-checked", async () => {
    const locks = new RedisDocumentLockStore(() => redis as any);
    const key = documentLockKey("p", crypto.randomUUID());
    expect(await locks.tryLock(key, "a", 5_000)).toBe(true);
    expect(await locks.tryLock(key, "b", 5_000)).toBe(false);
    expect(await locks.renew(key, "b", 5_000)).toBe(false);
    await locks.unlock(key, "b");
    expect(await redis.get(key)).toBe("a");
    expect(await locks.renew(key, "a", 5_000)).toBe(true);
    await locks.unlock(key, "a");
    expect(await redis.get(key)).toBeNull();
    expect(await locks.tryLock(key, "b", 50)).toBe(true);
    await Bun.sleep(120);
    expect(await locks.renew(key, "b", 5_000)).toBe(false);
  });
});
