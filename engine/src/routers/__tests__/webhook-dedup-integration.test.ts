/**
 * Integration test for webhook idempotency against REAL Postgres.
 *
 * The unit tests in webhook-dedup.test.ts cover pure key-extraction logic with
 * mocks. What a mock CANNOT prove is the thing that actually matters here: that
 * `INSERT ... ON CONFLICT (webhook_id, dedup_key) WHERE dedup_key IS NOT NULL
 * DO NOTHING` is atomic under REAL concurrent inserts — i.e. that two duplicate
 * Stripe deliveries racing each other can never both "win" and both run the
 * workflow. This test fires genuinely concurrent inserts at a real Postgres and
 * asserts exactly one succeeds.
 *
 * Standalone by design: DATABASE_URL must be set BEFORE `../webhooks` is first
 * imported (config.ts reads it once at module-load), so this file dynamically
 * imports the module under test inside beforeAll, AFTER the test DB is ready.
 * Run in isolation: `bun test src/routers/__tests__/webhook-dedup-integration.test.ts`
 * (do not mix into a full-suite `bun test` run — an earlier file may have
 * already imported core/config.ts with a different DATABASE_URL cached).
 *
 * Requires Docker locally unless TEST_DATABASE_URL is set (e.g. a CI service
 * container) — otherwise the whole suite is skipped.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import postgres from "postgres";

const IMAGE = "postgres:16";
const CONTAINER_PREFIX = "dypai-test-pg-engine-";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const SKIP = !process.env.TEST_DATABASE_URL && !dockerAvailable();

async function waitForPostgres(dsn: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    const probe = postgres(dsn, { max: 1, connect_timeout: 2 });
    try {
      await probe`SELECT 1`;
      await probe.end({ timeout: 1 });
      return;
    } catch (e) {
      lastErr = e;
      await probe.end({ timeout: 1 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Postgres not ready after ${timeoutMs}ms: ${lastErr}`);
}

describe.skipIf(SKIP)("webhook idempotency (real Postgres)", () => {
  let containerName: string | null = null;
  let dsn = "";
  let setupSql: ReturnType<typeof postgres>;
  // Imported dynamically in beforeAll, after DATABASE_URL is set — see file docblock.
  let webhookMod: typeof import("../webhooks");

  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      dsn = process.env.TEST_DATABASE_URL;
    } else {
      containerName = `${CONTAINER_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
      execFileSync("docker", [
        "run", "-d", "--rm", "--name", containerName,
        "-e", "POSTGRES_PASSWORD=postgres",
        "-P",
        IMAGE,
      ]);
      const portOutput = execFileSync("docker", ["port", containerName, "5432/tcp"], { encoding: "utf-8" });
      const lines = portOutput.trim().split("\n").filter(Boolean);
      const hostPort = lines[lines.length - 1]!.split(":").pop();
      dsn = `postgresql://postgres:postgres@127.0.0.1:${hostPort}/postgres`;
      await waitForPostgres(dsn);
    }

    // Minimal schema: only what the dedup code path touches (not the full
    // system.* schema — that's exercised on the api/Python side).
    setupSql = postgres(dsn, { max: 5 });
    await setupSql`CREATE SCHEMA IF NOT EXISTS system`;
    await setupSql`
      CREATE TABLE IF NOT EXISTS system.webhooks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL UNIQUE
      )
    `;
    await setupSql`
      CREATE TABLE IF NOT EXISTS system.webhook_runs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        webhook_id UUID NOT NULL,
        endpoint_id UUID,
        status TEXT NOT NULL DEFAULT 'queued',
        request_id UUID,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        error TEXT,
        trigger_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        response_payload JSONB
      )
    `;

    process.env.DATABASE_URL = dsn;
    webhookMod = await import("../webhooks");
  }, 60_000);

  afterAll(async () => {
    await setupSql?.end({ timeout: 2 }).catch(() => {});
    if (containerName) {
      try {
        execFileSync("docker", ["stop", containerName]);
      } catch {
        /* best effort */
      }
    }
  });

  test("ensureWebhookDedupSchema adds dedup_key/event_key/attempt_number + indexes, idempotently", async () => {
    const ok1 = await webhookMod.ensureWebhookDedupSchema("proj-1");
    const ok2 = await webhookMod.ensureWebhookDedupSchema("proj-1"); // cached promise, no re-run
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);

    const cols = await setupSql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'system' AND table_name = 'webhook_runs'
        AND column_name IN ('dedup_key', 'event_key', 'attempt_number')
      ORDER BY column_name
    `;
    expect(cols.map((c) => c.column_name)).toEqual([
      "attempt_number",
      "dedup_key",
      "event_key",
    ]);

    const idx = await setupSql`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'system' AND tablename = 'webhook_runs'
        AND indexname IN ('webhook_runs_dedup_uniq', 'idx_webhook_runs_event_key')
      ORDER BY indexname
    `;
    expect(idx.map((i) => i.indexname)).toEqual([
      "idx_webhook_runs_event_key",
      "webhook_runs_dedup_uniq",
    ]);
  });

  test("concurrent duplicate deliveries: exactly ONE insert wins the unique index", async () => {
    await webhookMod.ensureWebhookDedupSchema("proj-2");
    const [webhook] = await setupSql`
      INSERT INTO system.webhooks (name) VALUES ('concurrency-test-webhook') RETURNING id
    `;
    const webhookId = webhook!.id as string;
    const dedupKey = "stripe:evt_concurrent_test_1";

    // Fire genuinely concurrent inserts with the SAME dedup key — the exact
    // ON CONFLICT shape used by the real POST handler.
    const N = 8;
    const attempts = Array.from({ length: N }, () =>
      setupSql`
        INSERT INTO system.webhook_runs (webhook_id, status, trigger_payload, dedup_key)
        VALUES (${webhookId}, 'running', '{}'::jsonb, ${dedupKey})
        ON CONFLICT (webhook_id, dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
        RETURNING id
      `
    );
    const results = await Promise.all(attempts);
    const winners = results.filter((r) => r.length === 1);
    expect(winners.length).toBe(1);

    const [{ n }] = await setupSql`
      SELECT count(*)::int AS n FROM system.webhook_runs WHERE dedup_key = ${dedupKey}
    `;
    expect(n).toBe(1);
  });

  test("different dedup keys on the same webhook are NOT deduplicated against each other", async () => {
    await webhookMod.ensureWebhookDedupSchema("proj-3");
    const [webhook] = await setupSql`
      INSERT INTO system.webhooks (name) VALUES ('concurrency-test-webhook-2') RETURNING id
    `;
    const webhookId = webhook!.id as string;

    for (const key of ["stripe:evt_a", "stripe:evt_b"]) {
      await setupSql`
        INSERT INTO system.webhook_runs (webhook_id, status, trigger_payload, dedup_key)
        VALUES (${webhookId}, 'running', '{}'::jsonb, ${key})
        ON CONFLICT (webhook_id, dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
      `;
    }
    const [{ n }] = await setupSql`
      SELECT count(*)::int AS n FROM system.webhook_runs WHERE webhook_id = ${webhookId}
    `;
    expect(n).toBe(2);
  });

  test("a NULL dedup_key (non-deduped delivery) never collides with anything", async () => {
    const [webhook] = await setupSql`
      INSERT INTO system.webhooks (name) VALUES ('no-dedup-webhook') RETURNING id
    `;
    const webhookId = webhook!.id as string;

    for (let i = 0; i < 3; i++) {
      await setupSql`
        INSERT INTO system.webhook_runs (webhook_id, status, trigger_payload)
        VALUES (${webhookId}, 'running', '{}'::jsonb)
      `;
    }
    const [{ n }] = await setupSql`
      SELECT count(*)::int AS n FROM system.webhook_runs WHERE webhook_id = ${webhookId}
    `;
    expect(n).toBe(3); // the partial unique index (WHERE dedup_key IS NOT NULL) never applies
  });

  test("extractWebhookDedupKey (re-exported) matches the standalone unit-tested behavior", () => {
    expect(webhookMod.extractWebhookDedupKey({ id: "evt_x", object: "event" }, {})).toBe("stripe:evt_x");
    expect(webhookMod.extractWebhookDedupKey({}, { "idempotency-key": "abc" })).toBe("idem:abc");
  });
});
