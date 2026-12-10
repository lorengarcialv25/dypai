/**
 * Integration tests for webhook claim / finish against REAL Postgres.
 * Skip unless TEST_DATABASE_URL or Docker is available.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import postgres from "postgres";

const IMAGE = "postgres:16";
const CONTAINER_PREFIX = "dypai-test-pg-claim-";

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

describe.skipIf(SKIP)("webhook-run-claim (real Postgres)", () => {
  let containerName: string | null = null;
  let dsn = "";
  let setupSql: ReturnType<typeof postgres>;
  let claimMod: typeof import("../webhook-run-claim");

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
      const portOutput = execFileSync("docker", ["port", containerName, "5432/tcp"], {
        encoding: "utf-8",
      });
      const lines = portOutput.trim().split("\n").filter(Boolean);
      const hostPort = lines[lines.length - 1]!.split(":").pop();
      dsn = `postgresql://postgres:postgres@127.0.0.1:${hostPort}/postgres`;
      await waitForPostgres(dsn);
    }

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
    // Fresh module load after DATABASE_URL is set
    claimMod = await import("../webhook-run-claim");
    await claimMod.ensureWebhookRunSchema("proj-claim");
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

  async function newWebhook(): Promise<string> {
    const [row] = await setupSql`
      INSERT INTO system.webhooks (name)
      VALUES (${`wh-${crypto.randomUUID().slice(0, 8)}`})
      RETURNING id::text AS id
    `;
    return row!.id as string;
  }

  test("failed attempt clears reservation so the same event can retry", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_retry_1";
    const first = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;

    await claimMod.finishWebhookRunFailure(first.runId, "boom");

    const second = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(second.kind).toBe("execute");
    if (second.kind !== "execute") return;
    expect(second.attemptNumber).toBe(2);

    const [{ n }] = await setupSql`
      SELECT count(*)::int AS n FROM system.webhook_runs
      WHERE webhook_id = ${webhookId}::uuid AND event_key = ${eventKey}
    `;
    expect(n).toBe(2);
  });

  const claimOpts = (webhookId: string, eventKey: string) => ({
    webhookId,
    endpointId: null,
    executionId: crypto.randomUUID(),
    triggerPayload: "{}",
    eventKey,
    attemptCap: 8,
    attemptCapEnforced: false,
    claimTtlSeconds: 900,
  });

  const expectFailure = {
    reason_code: "expect_failed",
    error_detail: { expect_result: { passed: false, evaluated: 1, failures: [{ id: "queue_drained", message: "Reports still pending", reason: "predicate_false" }] } },
  };

  /**
   * DYP-266: un fallo de expectativa llega DESPUÉS de los efectos. La reserva
   * se conserva y el acuse se guarda: un reenvío del proveedor recibe el
   * mismo acuse y no vuelve a ejecutar el trabajo. Este esquema de prueba NO
   * tiene reason_code/error_detail: cubre el proyecto sin backfill (42703).
   */
  test("expect_failed keeps the reservation: a re-delivery replays the acknowledgement instead of executing", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_expect_1";
    const first = await claimMod.claimWebhookRun(claimOpts(webhookId, eventKey));
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;

    const terminal = { ok: false, code: "EXPECT_FAILED", reason_code: "expect_failed", run_id: first.runId };
    await claimMod.finishWebhookRunFailure(first.runId, "Expectation 'queue_drained' failed", expectFailure, terminal);

    const second = await claimMod.claimWebhookRun(claimOpts(webhookId, eventKey));
    expect(second.kind).toBe("expect_failed_replay");
    if (second.kind !== "expect_failed_replay") return;
    expect(second.runId).toBe(first.runId);
    expect(second.responsePayload).toEqual(terminal);

    const [row] = await setupSql`
      SELECT status, error, dedup_key, to_jsonb(wr)->>'reason_code' AS reason_code
      FROM system.webhook_runs wr WHERE id = ${first.runId}::uuid
    `;
    expect(row!.status).toBe("failed");
    expect(row!.dedup_key).toBe(eventKey);
    expect(row!.error).toContain("queue_drained");
    expect(row!.reason_code).toBeNull(); // columns absent here: marker survives without them

    const [{ n }] = await setupSql`
      SELECT count(*)::int AS n FROM system.webhook_runs
      WHERE webhook_id = ${webhookId}::uuid AND event_key = ${eventKey}
    `;
    expect(n).toBe(1);
  });

  test("expect_failed stores the structured reason once the columns exist", async () => {
    await setupSql`ALTER TABLE system.webhook_runs ADD COLUMN IF NOT EXISTS reason_code TEXT`;
    await setupSql`ALTER TABLE system.webhook_runs ADD COLUMN IF NOT EXISTS error_detail JSONB`;
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_expect_2";
    const first = await claimMod.claimWebhookRun(claimOpts(webhookId, eventKey));
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;

    await claimMod.finishWebhookRunFailure(first.runId, "Expectation 'queue_drained' failed", expectFailure, { ok: false, code: "EXPECT_FAILED" });

    const [row] = await setupSql`
      SELECT status, dedup_key, reason_code, error_detail, response_payload
      FROM system.webhook_runs WHERE id = ${first.runId}::uuid
    `;
    expect(row!.status).toBe("failed");
    expect(row!.dedup_key).toBe(eventKey);
    expect(row!.reason_code).toBe("expect_failed");
    expect(row!.error_detail).toEqual(expectFailure.error_detail);
    expect(row!.response_payload).toEqual({ ok: false, code: "EXPECT_FAILED" });

    const replay = await claimMod.claimWebhookRun(claimOpts(webhookId, eventKey));
    expect(replay.kind).toBe("expect_failed_replay");

    // An ordinary failure on another event still clears its reservation.
    const other = await claimMod.claimWebhookRun(claimOpts(webhookId, "stripe:evt_expect_3"));
    if (other.kind !== "execute") throw new Error("expected execute");
    await claimMod.finishWebhookRunFailure(other.runId, "boom", {});
    const retry = await claimMod.claimWebhookRun(claimOpts(webhookId, "stripe:evt_expect_3"));
    expect(retry.kind).toBe("execute");
  });

  test("success blocks a third attempt with cached replay", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_success_1";
    const first = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    await claimMod.finishWebhookRunSuccess(first.runId, { ok: true, paid: 1 });

    const replay = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(replay.kind).toBe("success_replay");
    if (replay.kind !== "success_replay") return;
    expect(replay.responsePayload).toEqual({ ok: true, paid: 1 });
  });

  test("in-flight duplicate returns in_flight", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_inflight_1";
    const first = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(first.kind).toBe("execute");

    const second = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(second.kind).toBe("in_flight");
  });

  test("second failure does not collide on unique index", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_fail_twice";
    for (const expectedAttempt of [1, 2]) {
      const claim = await claimMod.claimWebhookRun({
        webhookId,
        endpointId: null,
        executionId: crypto.randomUUID(),
        triggerPayload: "{}",
        eventKey,
        attemptCap: 8,
        attemptCapEnforced: false,
        claimTtlSeconds: 900,
      });
      expect(claim.kind).toBe("execute");
      if (claim.kind !== "execute") return;
      expect(claim.attemptNumber).toBe(expectedAttempt);
      await claimMod.finishWebhookRunFailure(claim.runId, `fail-${expectedAttempt}`);
    }
    const [{ n }] = await setupSql`
      SELECT count(*)::int AS n FROM system.webhook_runs
      WHERE webhook_id = ${webhookId}::uuid
        AND event_key = ${eventKey}
        AND status = 'failed'
        AND dedup_key IS NULL
    `;
    expect(n).toBe(2);
  });

  test("cap enforced → exhausted + rejected reservation", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_cap";
    for (let i = 0; i < 2; i++) {
      const claim = await claimMod.claimWebhookRun({
        webhookId,
        endpointId: null,
        executionId: crypto.randomUUID(),
        triggerPayload: "{}",
        eventKey,
        attemptCap: 2,
        attemptCapEnforced: true,
        claimTtlSeconds: 900,
      });
      expect(claim.kind).toBe("execute");
      if (claim.kind !== "execute") return;
      await claimMod.finishWebhookRunFailure(claim.runId, "still broken");
    }
    const exhausted = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 2,
      attemptCapEnforced: true,
      claimTtlSeconds: 900,
    });
    expect(exhausted.kind).toBe("exhausted");

    // Further retries stay exhausted (reservation held)
    const again = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 2,
      attemptCapEnforced: true,
      claimTtlSeconds: 900,
    });
    expect(again.kind).toBe("exhausted");
  });

  test("stale claim is reclaimed", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_stale";
    const first = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;

    // Backdate started_at so TTL expires
    await setupSql`
      UPDATE system.webhook_runs
      SET started_at = NOW() - INTERVAL '1 hour'
      WHERE id = ${first.runId}::uuid
    `;

    const reclaimed = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 60,
    });
    expect(reclaimed.kind).toBe("execute");
    if (reclaimed.kind !== "execute") return;
    expect(reclaimed.attemptNumber).toBe(2);
  });

  test("concurrent claims: exactly one winner executes", async () => {
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_race";

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        claimMod.claimWebhookRun({
          webhookId,
          endpointId: null,
          executionId: crypto.randomUUID(),
          triggerPayload: "{}",
          eventKey,
          attemptCap: 8,
          attemptCapEnforced: false,
          claimTtlSeconds: 900,
        }),
      ),
    );

    const winners = results.filter((r) => r.kind === "execute");
    const blocked = results.filter((r) => r.kind === "in_flight");
    expect(winners).toHaveLength(1);
    expect(blocked).toHaveLength(7);
  });

  test("old-pod row (dedup_key only, null event_key) is visible to new runtime", async () => {
    // Rolling deploy: old pods insert dedup_key without writing event_key.
    // New runtime must COALESCE and still short-circuit success.
    const webhookId = await newWebhook();
    const eventKey = "stripe:evt_legacy_pod";
    const runId = crypto.randomUUID();

    await setupSql`
      INSERT INTO system.webhook_runs (
        id, webhook_id, status, received_at, started_at, finished_at,
        trigger_payload, dedup_key, event_key, attempt_number, response_payload
      ) VALUES (
        ${runId}::uuid, ${webhookId}::uuid, 'success', NOW(), NOW(), NOW(),
        '{}', ${eventKey}, NULL, 1, ${setupSql.json({ legacy: true })}
      )
    `;

    const replay = await claimMod.claimWebhookRun({
      webhookId,
      endpointId: null,
      executionId: crypto.randomUUID(),
      triggerPayload: "{}",
      eventKey,
      attemptCap: 8,
      attemptCapEnforced: false,
      claimTtlSeconds: 900,
    });
    expect(replay.kind).toBe("success_replay");
    if (replay.kind !== "success_replay") return;
    expect(replay.responsePayload).toEqual({ legacy: true });
  });
});
