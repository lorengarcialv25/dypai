/**
 * dypai_mail idempotency against a REAL Redis (the Lua reservation scripts)
 * and a REAL PostgreSQL (the ledger writer). Skipped unless both are given:
 *
 *   DYPAI_MAIL_TEST_REDIS_URL=redis://127.0.0.1:6379/15        (flushed!)
 *   DYPAI_MAIL_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/hm973_test
 *
 * The database gets a stand-in `public.organization_usage_ledger` (same
 * columns as the control plane, without foreign keys) and is truncated
 * between tests. Only the email provider is mocked.
 */
import { describe, it, expect, spyOn, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import Redis from "ioredis";
import postgres from "postgres";
import { DypaiMailNode, dypaiMailTiming } from "../dypai-mail";
import { recordManagedEmailSend, setBillingDbForTests } from "../dypai-mail/billing";
import { mockContext } from "./helpers";
import * as configModule from "../../../core/config";
import { emailQuotaManager, sendLockKey, sendReservationKey } from "../../../core/emailQuota";
import { redisClient } from "../../../core/redis";
import { requestConfigStorage, requestProjectIdStorage } from "../../../core/db";

const redisUrl = process.env.DYPAI_MAIL_TEST_REDIS_URL;
const databaseUrl = process.env.DYPAI_MAIL_TEST_DATABASE_URL;

const PROJECT = "11111111-1111-1111-1111-111111111111";
const ORG = "33333333-3333-3333-3333-333333333333";
const LIMIT = 100;

describe.skipIf(!redisUrl || !databaseUrl)("dypai_mail idempotency — real Redis and PostgreSQL", () => {
  let redis: Redis;
  let sql: ReturnType<typeof postgres>;
  let resendCalls: Array<{ key: string; body: any }>;
  let resendResponder: (n: number, init: any) => Response | Promise<Response>;
  let redisAvailable: boolean;
  const spies: Array<{ mockRestore?: () => void }> = [];

  const counterKey = () => `email_usage:${ORG}:${new Date().toISOString().slice(0, 7)}`;
  const usage = async () => Number((await redis.get(counterKey())) ?? 0);
  const ledgerRows = async () =>
    sql`SELECT metadata->>'send_key' AS send_key, metadata->>'provider_message_id' AS message_id
        FROM public.organization_usage_ledger ORDER BY id`;

  function ctxFor(extra: Record<string, any> = {}, executionId = "exec-1") {
    const ctx = mockContext({ to: "c@test.com", subject: "Factura", body_type: "html", html: "<p>x</p>", ...extra });
    (ctx.context.currentUser as any).execution_id = executionId;
    ctx.step = { id: "send_invoice", node_type: "dypai_mail" };
    return ctx;
  }
  const run = (ctx: ReturnType<typeof ctxFor>) => requestProjectIdStorage.run(PROJECT, () => DypaiMailNode.run(ctx));
  const json = (body: any, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  beforeAll(async () => {
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: 1 });
    sql = postgres(databaseUrl!, { max: 6, prepare: false, onnotice: () => {} });
    await sql`
      CREATE TABLE IF NOT EXISTS public.organization_usage_ledger (
        id BIGSERIAL PRIMARY KEY,
        organization_id UUID NOT NULL,
        project_id UUID,
        metric_code TEXT NOT NULL,
        quantity NUMERIC(18, 6) NOT NULL DEFAULT 0,
        quantity_unit TEXT NOT NULL DEFAULT 'seconds',
        project_class TEXT,
        usage_start_at TIMESTAMP WITHOUT TIME ZONE,
        usage_end_at TIMESTAMP WITHOUT TIME ZONE,
        recorded_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
        source TEXT NOT NULL DEFAULT 'system',
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        polar_sync_status TEXT
      )`;
  });

  afterAll(async () => {
    setBillingDbForTests(null);
    await sql?.end({ timeout: 5 });
    redis?.disconnect();
  });

  beforeEach(async () => {
    await redis.flushdb();
    await sql`TRUNCATE public.organization_usage_ledger`;
    setBillingDbForTests(sql);
    resendCalls = [];
    redisAvailable = true;
    resendResponder = () => json({ id: "email_1" });
    dypaiMailTiming.sendLockWaitMs = 5_000;

    const real = configModule.getSettings();
    spies.push(spyOn(configModule, "getSettings").mockReturnValue({
      ...real,
      RESEND_API_KEY: "re_managed_key",
      DYPAI_MAIL_FROM_ADDRESS: "noreply@mail.dypai.ai",
    } as any));
    spies.push(spyOn(redisClient, "getClient").mockImplementation(() => (redisAvailable ? (redis as any) : null)));
    spies.push(spyOn(requestConfigStorage, "getStore").mockReturnValue({
      organization_id: ORG,
      email_monthly_limit: LIMIT,
      subscription_plan: "pro",
    } as any));
    spies.push(spyOn(globalThis, "fetch").mockImplementation((async (input: any, init: any = {}) => {
      if (String(input) !== "https://api.resend.com/emails") throw new Error(`unexpected fetch ${input}`);
      resendCalls.push({ key: init.headers["Idempotency-Key"], body: JSON.parse(init.body) });
      // Let concurrent attempts interleave around the provider call.
      await new Promise((r) => setTimeout(r, 5));
      return resendResponder(resendCalls.length, init);
    }) as any));
  });

  afterEach(() => {
    while (spies.length) spies.pop()?.mockRestore?.();
  });

  // ── B2: reservation and identity are one atomic step ──

  it("B2: concurrent attempts with the same key cannot send once the quota is exhausted", async () => {
    await redis.set(counterKey(), String(LIMIT));
    const results = await Promise.allSettled([run(ctxFor()), run(ctxFor()), run(ctxFor())]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(resendCalls).toHaveLength(0);
    expect(await redis.keys("email_send:*")).toEqual([]);
    expect(await usage()).toBe(LIMIT);
  });

  it("B2: with one slot left, same-key attempts share it and a different key is refused", async () => {
    await redis.set(counterKey(), String(LIMIT - 1));
    const results = await Promise.allSettled([
      run(ctxFor()),
      run(ctxFor()),
      run(ctxFor({}, "exec-other")),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    expect(await usage()).toBe(LIMIT);
    expect(new Set(resendCalls.map((c) => c.key)).size).toBe(1);
  });

  it("B2: the marker is written with the reservation (24 h TTL) and never without it", async () => {
    await run(ctxFor());
    const [marker] = await redis.keys("email_send:*");
    expect(await redis.get(marker)).toBe(`sent|${counterKey()}|email_1`);
    const ttl = await redis.ttl(marker);
    expect(ttl).toBeGreaterThan(86_000);
    expect(ttl).toBeLessThanOrEqual(86_400);
    expect(await redis.pttl(counterKey())).toBeGreaterThan(0);
  });

  it("unlimited plans still record the identity but never touch the counter", async () => {
    spies.push(spyOn(requestConfigStorage, "getStore").mockReturnValue({ organization_id: ORG, email_monthly_limit: 0 } as any));
    await run(ctxFor());
    await run(ctxFor());
    expect(await redis.exists(counterKey())).toBe(0);
    const [marker] = await redis.keys("email_send:*");
    expect(await redis.get(marker)).toBe("sent||email_1");
    expect(await ledgerRows()).toHaveLength(1);
  });

  // ── I1: compensate only definitive rejections ──

  it("I1: an ambiguous failure keeps slot and identity; the retry reuses both after the quota ran out", async () => {
    let connectionDown = true;
    resendResponder = () => {
      if (connectionDown) throw new TypeError("socket hang up");
      return json({ id: "email_accepted" });
    };
    await expect(run(ctxFor())).rejects.toThrow();
    expect(await usage()).toBe(1);
    expect(await redis.keys("email_send:*")).toHaveLength(1);

    connectionDown = false;
    await redis.set(counterKey(), String(LIMIT)); // others used up the month meanwhile
    const retry = await run(ctxFor());
    expect(retry.id).toBe("email_accepted");
    expect(await usage()).toBe(LIMIT);
    expect(new Set(resendCalls.map((c) => c.key)).size).toBe(1);
    expect(await ledgerRows()).toHaveLength(1);
  }, 15_000);

  it("I1: a definitive 4xx gives the slot back and forgets the identity", async () => {
    resendResponder = () => json({ name: "validation_error", message: "bad" }, 422);
    await expect(run(ctxFor())).rejects.toThrow(/\(422\)/);
    expect(await usage()).toBe(0);
    expect(await redis.keys("email_send:*")).toEqual([]);
    expect(await ledgerRows()).toHaveLength(0);
  });

  it("release is owner-checked, never touches a `sent` marker nor another month's counter", async () => {
    const key = "f".repeat(64);
    await redis.set(counterKey(), "7");

    // Previous month's reservation: forgotten, not decremented.
    await redis.set(sendReservationKey(key), `reserved|email_usage:${ORG}:2000-01`);
    await redis.set(sendLockKey(key), "tok");
    await emailQuotaManager.releaseForSend(ORG, key, "tok");
    expect(await usage()).toBe(7);
    expect(await redis.exists(sendReservationKey(key))).toBe(0);

    // Lock held by someone else: nothing happens.
    await redis.set(sendReservationKey(key), `reserved|${counterKey()}`);
    await redis.set(sendLockKey(key), "other");
    await emailQuotaManager.releaseForSend(ORG, key, "tok");
    expect(await usage()).toBe(7);
    expect(await redis.exists(sendReservationKey(key))).toBe(1);

    // Marked as sent: final, even for the lock owner.
    await redis.set(sendLockKey(key), "tok");
    await emailQuotaManager.markSendSent(key, "email_x");
    await emailQuotaManager.releaseForSend(ORG, key, "tok");
    expect(await usage()).toBe(7);
    expect(await redis.get(sendReservationKey(key))).toBe(`sent|${counterKey()}|email_x`);

    // Owner + reserved: slot back.
    await redis.set(sendReservationKey(key), `reserved|${counterKey()}`);
    await emailQuotaManager.releaseForSend(ORG, key, "tok");
    expect(await usage()).toBe(6);
  });

  // ── N1: sends are serialized per identity ──

  it("N1: 429 then 200 on the same identity — the 429 cannot erase the slot of the send", async () => {
    const spans: Array<[number, number]> = [];
    resendResponder = async (n) => {
      const start = Date.now();
      await new Promise((r) => setTimeout(r, 30));
      spans.push([start, Date.now()]);
      return n <= 3 ? json({ name: "rate_limit_exceeded", message: "slow down" }, 429) : json({ id: "email_b" });
    };
    const a = run(ctxFor());
    await new Promise((r) => setTimeout(r, 5));
    const b = run(ctxFor());
    const [ra, rb] = await Promise.allSettled([a, b]);
    expect(ra.status).toBe("rejected");
    expect(rb.status).toBe("fulfilled");
    expect(spans[3][0]).toBeGreaterThanOrEqual(spans[2][1]);
    expect(await usage()).toBe(1);
    const [marker] = await redis.keys("email_send:*:quota");
    expect(await redis.get(marker)).toBe(`sent|${counterKey()}|email_b`);
    expect(await redis.keys("email_send:*:lock")).toEqual([]);
    expect(await ledgerRows()).toHaveLength(1);
  }, 15_000);

  it("N1: 200 then 429 on the same identity — the slot stays consumed", async () => {
    resendResponder = async (n) => {
      await new Promise((r) => setTimeout(r, 20));
      return n === 1 ? json({ id: "email_a" }) : json({ name: "rate_limit_exceeded", message: "slow down" }, 429);
    };
    const a = run(ctxFor());
    await new Promise((r) => setTimeout(r, 5));
    const b = run(ctxFor());
    const [ra, rb] = await Promise.allSettled([a, b]);
    expect(ra.status).toBe("fulfilled");
    expect(rb.status).toBe("rejected");
    expect(await usage()).toBe(1);
  }, 15_000);

  it("N1: a same-identity attempt that cannot get the lock fails without provider or quota", async () => {
    dypaiMailTiming.sendLockWaitMs = 200;
    resendResponder = async () => {
      await new Promise((r) => setTimeout(r, 600));
      return json({ id: "email_slow" });
    };
    const a = run(ctxFor());
    await new Promise((r) => setTimeout(r, 20));
    await expect(run(ctxFor())).rejects.toThrow(/already being sent by another attempt/);
    expect(resendCalls).toHaveLength(1);
    expect((await a).id).toBe("email_slow");
    expect(await usage()).toBe(1);
  });

  // ── N7: a Redis that stops answering (socket open) cannot hang the send ──

  it("N7: Redis paused during the lock ⇒ retryable error without sending; the late grant is unlocked", async () => {
    const admin = new Redis(redisUrl!);
    dypaiMailTiming.redisOpTimeoutMs = 150;
    try {
      await admin.call("CLIENT", "PAUSE", "700", "ALL");
      const started = Date.now();
      await expect(run(ctxFor())).rejects.toThrow(/could not confirm this send right now, so nothing was sent/);
      expect(Date.now() - started).toBeLessThan(600);
      expect(resendCalls).toHaveLength(0);
      // After the pause the queued SET NX succeeds late and must be released.
      await new Promise((r) => setTimeout(r, 1_000));
      expect(await redis.keys("email_send:*")).toEqual([]);
      expect(await usage()).toBe(0);
    } finally {
      await admin.call("CLIENT", "UNPAUSE").catch(() => {});
      admin.disconnect();
      dypaiMailTiming.redisOpTimeoutMs = 1_500;
    }
  });

  it("N7: Redis paused right after the provider accepted ⇒ result returned and ledger written anyway", async () => {
    const admin = new Redis(redisUrl!);
    dypaiMailTiming.redisOpTimeoutMs = 150;
    resendResponder = async () => {
      // Redis stops answering while the provider is accepting the email.
      await admin.call("CLIENT", "PAUSE", "1500", "ALL");
      return json({ id: "email_paused" });
    };
    try {
      const started = Date.now();
      const result = await run(ctxFor());
      expect(result.id).toBe("email_paused");
      expect(Date.now() - started).toBeLessThan(1_200);
      const rows = await ledgerRows();
      expect(rows.map((r) => r.message_id)).toEqual(["email_paused"]);
    } finally {
      await admin.call("CLIENT", "UNPAUSE").catch(() => {});
      admin.disconnect();
      dypaiMailTiming.redisOpTimeoutMs = 1_500;
    }
    // Once Redis answers again, the queued MARK_SENT/UNLOCK complete.
    await new Promise((r) => setTimeout(r, 300));
    const [marker] = await redis.keys("email_send:*:quota");
    expect(await redis.get(marker)).toBe(`sent|${counterKey()}|email_paused`);
    expect(await redis.keys("email_send:*:lock")).toEqual([]);
  });

  // ── I2: the ledger is deduplicated in PostgreSQL ──

  it("I2/N2: the real writer inserts one row per delivery (provider message id), also under concurrency", async () => {
    const usageFor = (sendKey: string | undefined, providerMessageId: string | undefined) => ({
      organizationId: ORG,
      projectId: PROJECT,
      subscriptionPlan: "pro",
      recipients: 1,
      ctx: ctxFor(),
      sendKey,
      providerMessageId,
    });
    expect(await recordManagedEmailSend(usageFor("k1", "m1"))).toBe("recorded");
    expect(await recordManagedEmailSend(usageFor("k1", "m1"))).toBe("duplicate");
    const concurrent = await Promise.all(Array.from({ length: 6 }, () => recordManagedEmailSend(usageFor("k2", "m2"))));
    expect(concurrent.filter((r) => r === "recorded")).toHaveLength(1);
    expect(concurrent.filter((r) => r === "duplicate")).toHaveLength(5);
    // N2: same send key after the provider window ⇒ a real new email with a new id ⇒ counted.
    expect(await recordManagedEmailSend(usageFor("k1", "m3"))).toBe("recorded");
    // Without a message id there is nothing to deduplicate on.
    await recordManagedEmailSend(usageFor("k4", undefined));
    const rows = await ledgerRows();
    expect(rows.map((r) => [r.send_key, r.message_id])).toEqual([
      ["k1", "m1"], ["k2", "m2"], ["k1", "m3"], ["k4", null],
    ]);
  });

  it("N2: the same message id in another project is a different delivery", async () => {
    const base = { organizationId: ORG, subscriptionPlan: "pro", recipients: 1, ctx: ctxFor(), sendKey: "k", providerMessageId: "m" };
    expect(await recordManagedEmailSend({ ...base, projectId: PROJECT })).toBe("recorded");
    expect(await recordManagedEmailSend({ ...base, projectId: "44444444-4444-4444-4444-444444444444" })).toBe("recorded");
  });

  it("N2: node-level — same send key, replayed id ⇒ 1 row; new id once the windows expired ⇒ 2 rows", async () => {
    await run(ctxFor());
    await run(ctxFor()); // provider replay: same id
    expect(await ledgerRows()).toHaveLength(1);

    // 25 h later: Resend and the Redis marker forgot the key; a new email goes out.
    await redis.flushdb();
    resendResponder = () => json({ id: "email_2" });
    await run(ctxFor());
    const rows = await ledgerRows();
    expect(rows.map((r) => r.message_id)).toEqual(["email_1", "email_2"]);
    expect(new Set(rows.map((r) => r.send_key)).size).toBe(1);
  });

  it("I2: a retry after a committed ledger write whose answer was lost adds no row", async () => {
    // First attempt: email sent and ledger committed, but the step is retried
    // anyway (e.g. the worker died before acknowledging).
    await run(ctxFor());
    await run(ctxFor());
    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].send_key).toBe(resendCalls[0].key);
  });

  it("I2: a crash between the send and the ledger write is recovered by the retry", async () => {
    // Billing DB unreachable on the first attempt: the email goes out, the
    // row is missing (best-effort writer logs and continues).
    const broken = postgres("postgres://nobody@127.0.0.1:1/none", { max: 1, connect_timeout: 1, prepare: false });
    setBillingDbForTests(broken);
    await run(ctxFor());
    expect(await ledgerRows()).toHaveLength(0);
    await broken.end({ timeout: 1 }).catch(() => {});

    setBillingDbForTests(sql);
    await run(ctxFor());
    expect(await ledgerRows()).toHaveLength(1);
    expect(await usage()).toBe(1);
  }, 15_000);

  it("I2: without Redis, retries still write a single ledger row", async () => {
    redisAvailable = false;
    await run(ctxFor());
    await run(ctxFor());
    expect(resendCalls).toHaveLength(2);
    expect(resendCalls[0].key).toBe(resendCalls[1].key);
    expect(await ledgerRows()).toHaveLength(1);
  });
});
