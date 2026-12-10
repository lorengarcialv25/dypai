/** Real HTTP router + orchestrator preflight + real Postgres; isolated DB per file. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { getSettings } from "../../core/config";
import { requestSqlStorage } from "../../core/db";
import { telemetry } from "../../core/telemetry";
import { debugEventBus } from "../../core/debugEventBus";
import { GraphScheduler } from "../../workflow/graphScheduler";
import { prepareExpectations } from "../../workflow/expectations";
import { describeJobFailure, jobResultError } from "../../workers/run-failure";
import * as dispatcher from "../../workers/dispatcher";
import route from "../webhooks";
import { finishWebhookRunFailure } from "../webhook-run-claim";

function dockerAvailable() {
  try { execFileSync("docker", ["info"], { stdio: "ignore" }); return true; }
  catch { return false; }
}
const SKIP = !process.env.TEST_DATABASE_URL && !dockerAvailable();

describe.skipIf(SKIP)("webhook expectations (HTTP + real Postgres)", () => {
  let container: string | undefined;
  let admin: ReturnType<typeof postgres>;
  let db: ReturnType<typeof postgres>;
  let dsn: string;
  const database = `dypai_expect_${crypto.randomUUID().replaceAll("-", "")}`;
  const settings = getSettings();
  const original = { mode: settings.EXPECTATIONS_MODE, async: settings.ASYNC_EXECUTION_ENABLED };
  const spies: Array<{ mockRestore(): void }> = [];
  let endpointId: string, hookName: string;
  let scheduler: ReturnType<typeof spyOn>;

  beforeAll(async () => {
    let baseDsn = process.env.TEST_DATABASE_URL;
    if (!baseDsn) {
      container = `dypai-test-pg-expect-${crypto.randomUUID().slice(0, 8)}`;
      execFileSync("docker", ["run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD=postgres", "-p", "127.0.0.1::5432", "postgres:16"]);
      const port = execFileSync("docker", ["port", container, "5432/tcp"], { encoding: "utf8" }).trim().split(":").pop();
      baseDsn = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
    }
    admin = postgres(baseDsn, { max: 1, connect_timeout: 2 });
    const deadline = Date.now() + 30_000;
    while (true) {
      try { await admin`SELECT 1`; break; }
      catch (error) { if (Date.now() >= deadline) throw error; await Bun.sleep(100); }
    }
    await admin`CREATE DATABASE ${admin(database)}`;
    const url = new URL(baseDsn);
    url.pathname = `/${database}`;
    dsn = url.toString();
    db = postgres(dsn, { max: 2 });
    await db`CREATE SCHEMA system`;
    await db`CREATE TABLE system.endpoints (
      id uuid PRIMARY KEY, name text, is_active boolean, workflow jsonb, workflow_source jsonb,
      workflow_registry_versions jsonb, workflow_code jsonb, response_cardinality text
    )`;
    await db`CREATE TABLE system.webhooks (
      id uuid PRIMARY KEY, name text, endpoint_id uuid, is_active boolean,
      last_called_at timestamptz, last_status text, total_calls int DEFAULT 0
    )`;
    await db`CREATE TABLE system.webhook_runs (
      id uuid PRIMARY KEY, webhook_id uuid, endpoint_id uuid, status text, request_id uuid,
      received_at timestamptz, started_at timestamptz, finished_at timestamptz, error text,
      trigger_payload jsonb, response_payload jsonb, reason_code text, error_detail jsonb
    )`;
    await db`CREATE SEQUENCE system.terminal_attempts`;
    await db`CREATE TABLE system.credentials (name text, type text, data_encrypted text)`;
    await db`INSERT INTO system.credentials VALUES ('DYP380_TEST', 'custom', 'dyp380-synthetic-secret-value')`;
  }, 60_000);

  afterAll(async () => {
    try {
      await db?.end({ timeout: 2 });
      if (admin) await admin`DROP DATABASE IF EXISTS ${admin(database)} WITH (FORCE)`;
    } finally {
      await admin?.end({ timeout: 2 });
      if (container) execFileSync("docker", ["stop", container]);
    }
  });

  const definition = (value = false) => ({ schema_version: "2.0", nodes: [{
    id: "return", node_type: "set_fields", parameters: { operation: "compose", fields: {} }, is_return: true,
  }], edges: [], expectations: { version: 1, rules: [{ id: "complete", message: "pending", predicate: { op: "literal", value } }] } });

  beforeEach(async () => {
    settings.EXPECTATIONS_MODE = "enforce";
    settings.ASYNC_EXECUTION_ENABLED = false;
    endpointId = crypto.randomUUID();
    hookName = `expect-${crypto.randomUUID()}`;
    await db`INSERT INTO system.endpoints(id,name,is_active,workflow_code)
      VALUES (${endpointId}::uuid,${hookName},true,${db.json(definition())})`;
    await db`INSERT INTO system.webhooks(id,name,endpoint_id,is_active)
      VALUES (${crypto.randomUUID()}::uuid,${hookName},${endpointId}::uuid,true)`;
    scheduler = spyOn(GraphScheduler.prototype, "run").mockResolvedValue({ ok: true });
    spies.push(scheduler, spyOn(telemetry, "trackExecution").mockResolvedValue(undefined as any),
      spyOn(debugEventBus, "emit").mockResolvedValue(undefined as any));
  });

  afterEach(async () => {
    while (spies.length) spies.pop()!.mockRestore();
    settings.EXPECTATIONS_MODE = original.mode;
    settings.ASYNC_EXECUTION_ENABLED = original.async;
    await db`DROP TRIGGER IF EXISTS reject_finish ON system.webhook_runs`;
  });

  const deliver = (body = "{}") => requestSqlStorage.run(db, () => route.request(`/${hookName}`, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": hookName }, body,
  }));
  const rows = () => db`SELECT * FROM system.webhook_runs WHERE endpoint_id=${endpointId}::uuid ORDER BY received_at`;
  const expire = () => db`UPDATE system.webhook_runs SET started_at=NOW()-INTERVAL '1 hour' WHERE endpoint_id=${endpointId}::uuid`;
  async function failWrites(count: number) {
    await db`ALTER SEQUENCE system.terminal_attempts RESTART WITH 1`;
    await db.unsafe(`CREATE OR REPLACE FUNCTION system.reject_finish() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF nextval('system.terminal_attempts') <= ${count} THEN RAISE EXCEPTION 'synthetic terminal write failure'; END IF; RETURN NEW; END $$`);
    await db`CREATE TRIGGER reject_finish BEFORE UPDATE OF status ON system.webhook_runs FOR EACH ROW EXECUTE FUNCTION system.reject_finish()`;
  }

  for (const worker of [false, true]) {
    test(`DYP-380: ${worker ? "worker" : "inline"} success preserves first response and redacts archive/replay`, async () => {
      await db`UPDATE system.endpoints SET workflow_code=${db.json(definition(true))} WHERE id=${endpointId}::uuid`;
      const output = { ok: true, detail: "dyp380-synthetic-secret-value", count: 42 };
      settings.ASYNC_EXECUTION_ENABLED = worker;
      scheduler.mockResolvedValue(output);
      const execution = worker
        ? spyOn(dispatcher, "submitJobAndWaitDirect").mockResolvedValue(output)
        : scheduler;
      if (worker) spies.push(execution);
      const input = JSON.stringify({ note: output.detail, count: 42 });
      const first = await deliver(input);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual(output);
      const [row] = await rows();
      expect(row.status).toBe("success");
      const trigger = typeof row.trigger_payload === "string" ? JSON.parse(row.trigger_payload) : row.trigger_payload;
      expect(trigger.body).toEqual({ note: "[secret:DYP380_TEST]", count: 42 });
      expect(row.response_payload).toEqual({ ...output, detail: "[secret:DYP380_TEST]" });
      const replay = await deliver(input);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(row.response_payload);
      expect(execution).toHaveBeenCalledTimes(1);
      expect(output.detail).toBe("dyp380-synthetic-secret-value");
    });
  }

  test("DYP-380: expectation failure archives a redacted terminal and does not repeat effects", async () => {
    const workflow = definition(false);
    workflow.expectations.rules[0]!.message = "failed dyp380-synthetic-secret-value";
    await db`UPDATE system.endpoints SET workflow_code=${db.json(workflow)} WHERE id=${endpointId}::uuid`;
    expect((await deliver()).status).toBe(200);
    const [row] = await rows();
    expect(row.reason_code).toBe("expect_failed");
    expect(JSON.stringify(row.response_payload)).not.toContain("dyp380-synthetic-secret-value");
    expect(JSON.stringify({ error: row.error, detail: row.error_detail })).not.toContain("dyp380-synthetic-secret-value");
    expect((await deliver()).status).toBe(200);
    expect(scheduler).toHaveBeenCalledTimes(1);
  });

  test("DYP-380: ordinary failure redacts message/detail and preserves retry semantics", async () => {
    scheduler.mockRejectedValue(new Error("upstream rejected dyp380-synthetic-secret-value"));
    expect((await deliver()).status).toBe(500);
    const [row] = await rows();
    expect(row.status).toBe("failed");
    expect(row.dedup_key).toBeNull();
    expect(row.error).toContain("[secret:DYP380_TEST]");
    expect(JSON.stringify({ error: row.error, detail: row.error_detail })).not.toContain("dyp380-synthetic-secret-value");
    expect((await deliver()).status).toBe(500);
    expect(scheduler).toHaveBeenCalledTimes(2);
  });

  for (const worker of [false, true]) {
    test(`DYP-494: ${worker ? "worker" : "inline"} missing credentials omits history and acknowledges duplicate once`, async () => {
      await db`ALTER TABLE system.credentials RENAME TO credentials_unavailable`;
      try {
        await db`UPDATE system.endpoints SET workflow_code=${db.json(definition(true))} WHERE id=${endpointId}::uuid`;
        const output = { ok: true, detail: "dyp494-secret-under-innocent-name" };
        settings.ASYNC_EXECUTION_ENABLED = worker;
        scheduler.mockResolvedValue(output);
        const execution = worker ? spyOn(dispatcher, "submitJobAndWaitDirect").mockResolvedValue(output) : scheduler;
        if (worker) spies.push(execution);
        const first = await deliver(JSON.stringify({ note: output.detail }));
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual(output);
        const [row] = await rows();
        const trigger = typeof row.trigger_payload === "string" ? JSON.parse(row.trigger_payload) : row.trigger_payload;
        expect(trigger).toEqual({ _dypai_content_omitted: "redaction_unavailable" });
        expect(row.response_payload).toEqual(trigger);
        const replay = await deliver();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual({ ok: true, deduplicated: true, content_omitted: true });
        expect(execution).toHaveBeenCalledTimes(1);
      } finally {
        await db`ALTER TABLE system.credentials_unavailable RENAME TO credentials`;
      }
    });
  }

  test("DYP-494: incomplete redaction retains expect_failed reservation and omits diagnostic secrets", async () => {
    await db`ALTER TABLE system.credentials RENAME TO credentials_unavailable`;
    try {
      const workflow = definition(false);
      workflow.expectations.rules[0]!.message = "dyp494-private-diagnostic";
      await db`UPDATE system.endpoints SET workflow_code=${db.json(workflow)} WHERE id=${endpointId}::uuid`;
      expect((await deliver()).status).toBe(200);
      const [row] = await rows();
      expect(row.reason_code).toBe("expect_failed");
      expect(row.dedup_key).toBeTruthy();
      expect(row.error).toBe("[content omitted: redaction unavailable]");
      expect(row.error_detail).toEqual({ _dypai_content_omitted: "redaction_unavailable" });
      expect(row.response_payload).toEqual({ _dypai_content_omitted: "redaction_unavailable" });
      const replay = await deliver();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ ok: false, code: "EXPECT_FAILED", reason_code: "expect_failed", replayed: true, content_omitted: true });
      expect(scheduler).toHaveBeenCalledTimes(1);
    } finally {
      await db`ALTER TABLE system.credentials_unavailable RENAME TO credentials`;
    }
  });

  test("DYP-494: one corrupt credential omits all payloads; recovery still replays once", async () => {
    const broken = Buffer.concat([Buffer.from([0x80]), Buffer.alloc(80)]).toString("base64url");
    await db`INSERT INTO system.credentials VALUES ('broken-dyp494', 'custom', ${broken})`;
    try {
      await db`UPDATE system.endpoints SET workflow_code=${db.json(definition(true))} WHERE id=${endpointId}::uuid`;
      scheduler.mockResolvedValue({ note: "dyp380-synthetic-secret-value" });
      expect((await deliver()).status).toBe(200);
      const [row] = await rows();
      expect(row.response_payload).toEqual({ _dypai_content_omitted: "redaction_unavailable" });
      await db`DELETE FROM system.credentials WHERE name='broken-dyp494'`;
      expect(await (await deliver()).json()).toEqual({ ok: true, deduplicated: true, content_omitted: true });
      expect(scheduler).toHaveBeenCalledTimes(1);
    } finally { await db`DELETE FROM system.credentials WHERE name='broken-dyp494'`; }
  });

  test("DYP-494: ordinary failure omits its message and keeps legitimate retries", async () => {
    await db`ALTER TABLE system.credentials RENAME TO credentials_unavailable`;
    try {
      scheduler.mockRejectedValue(new Error("dyp494-private-error"));
      expect((await deliver()).status).toBe(500);
      const [row] = await rows();
      expect(row.error).toBe("[content omitted: redaction unavailable]");
      expect(row.error_detail).toEqual({ _dypai_content_omitted: "redaction_unavailable" });
      expect(row.dedup_key).toBeNull();
      expect((await deliver()).status).toBe(500);
      expect(scheduler).toHaveBeenCalledTimes(2);
    } finally { await db`ALTER TABLE system.credentials_unavailable RENAME TO credentials`; }
  });

  test("reject does not claim an event; enforce re-delivery executes once", async () => {
    settings.EXPECTATIONS_MODE = "reject";
    const rejected = await deliver();
    expect(rejected.status).toBe(503);
    expect((await rejected.json() as any).code).toBe("EXPECT_RUNTIME_REJECTED");
    expect(await rows()).toHaveLength(0);
    expect(scheduler).not.toHaveBeenCalled();
    settings.EXPECTATIONS_MODE = "enforce";
    expect((await deliver()).status).toBe(200);
    const replay = await deliver();
    expect((await replay.json() as any).replayed).toBe(true);
    expect(scheduler).toHaveBeenCalledTimes(1);
  });

  test("invalid definition is a distinct preflight and reserves no event", async () => {
    await db`UPDATE system.endpoints SET workflow_code=${db.json({ ...definition(), expectations: { version: 99 } })} WHERE id=${endpointId}::uuid`;
    const rejected = await deliver();
    expect(rejected.status).toBe(422);
    expect((await rejected.json() as any).code).toBe("EXPECT_DEFINITION_INVALID");
    expect(await rows()).toHaveLength(0);
    expect(scheduler).not.toHaveBeenCalled();
  });

  test("a worker's serialized preflight releases the router's claim", async () => {
    settings.ASYNC_EXECUTION_ENABLED = true;
    let error: any;
    try { prepareExpectations(definition(), "reject"); } catch (caught) { error = caught; }
    spies.push(spyOn(dispatcher, "submitJobAndWaitDirect").mockRejectedValue(
      jobResultError(JSON.parse(JSON.stringify({ error: error.message, ...describeJobFailure(error) }))),
    ));
    expect((await deliver()).status).toBe(503);
    expect((await rows())[0]).toMatchObject({ status: "failed", dedup_key: null, response_payload: null, reason_code: "expectations_rejected" });
    settings.ASYNC_EXECUTION_ENABLED = false;
    expect((await deliver()).status).toBe(200);
    expect(scheduler).toHaveBeenCalledTimes(1);
  });

  test("bounded terminal write retries complete without repeating effects", async () => {
    await failWrites(2);
    const result = await deliver();
    expect(result.status).toBe(200);
    expect((await rows())[0]).toMatchObject({ status: "failed", reason_code: "expect_failed" });
    expect((await deliver()).status).toBe(200);
    expect(scheduler).toHaveBeenCalledTimes(1);
  });

  test("an unconfirmed terminal returns 503 and stays protected past TTL, across a second process", async () => {
    await failWrites(100);
    const result = await deliver();
    expect(result.status).toBe(503);
    expect((await result.json() as any).code).toBe("WEBHOOK_RECONCILIATION_REQUIRED");
    const [row] = await rows();
    expect(row).toMatchObject({ status: "running", response_payload: { _dypai_replay_policy: "manual_on_uncertain" } });
    await db`DROP TRIGGER reject_finish ON system.webhook_runs`;
    expect((await deliver()).status).toBe(503);
    await expire();
    const stale = await deliver();
    expect(stale.status).toBe(503);
    expect((await stale.json() as any).code).toBe("WEBHOOK_RECONCILIATION_REQUIRED");
    const options = { webhookId: row!.webhook_id, endpointId, executionId: crypto.randomUUID(), triggerPayload: "{}",
      eventKey: `idem:${hookName}`, attemptCap: 8, attemptCapEnforced: false, claimTtlSeconds: 1, protectEffects: true };
    const script = `import postgres from 'postgres'; import {requestSqlStorage} from './src/core/db';
      import {claimWebhookRun} from './src/routers/webhook-run-claim';
      const db=postgres(process.env.WEBHOOK_TEST_DSN); const result=await requestSqlStorage.run(db,()=>claimWebhookRun(${JSON.stringify(options)}));
      console.log(JSON.stringify(result)); await db.end(); process.exit(0);`;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      cwd: new URL("../../..", import.meta.url).pathname,
      env: { ...process.env, WEBHOOK_TEST_DSN: dsn }, stdout: "pipe", stderr: "pipe",
    });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ kind: "reconciliation_required", runId: row!.id });
    expect(scheduler).toHaveBeenCalledTimes(1);

    // A reconciler with proof of the known terminal may finish the SAME row.
    await requestSqlStorage.run(db, () => finishWebhookRunFailure(row!.id, "Expectation failed", {
      reason_code: "expect_failed", error_detail: { expect_result: { passed: false, evaluated: 1, failures: [] } },
    }, { ok: false, code: "EXPECT_FAILED" }));
    expect((await (await deliver()).json() as any).replayed).toBe(true);
    expect(scheduler).toHaveBeenCalledTimes(1);
  });

  test("success persistence failure also retains the reservation", async () => {
    await db`UPDATE system.endpoints SET workflow_code=${db.json(definition(true))} WHERE id=${endpointId}::uuid`;
    await failWrites(100);
    expect((await deliver()).status).toBe(503);
    await db`DROP TRIGGER reject_finish ON system.webhook_runs`;
    await expire();
    expect((await deliver()).status).toBe(503);
    expect(scheduler).toHaveBeenCalledTimes(1);
  });

  test("legacy columns still persist the terminal and cause-only failures keep their detail", async () => {
    const cause = { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: { passed: false, evaluated: 1, failures: [] } };
    scheduler.mockRejectedValueOnce(Object.assign(new Error("child timeout backlog"), { name: "CodeSandboxError", cause }));
    expect((await deliver()).status).toBe(500);
    expect((await rows())[0]).toMatchObject({ reason_code: null, error_detail: { cause }, dedup_key: null });
    await db`ALTER TABLE system.webhook_runs DROP COLUMN reason_code, DROP COLUMN error_detail`;
    try {
      expect((await deliver()).status).toBe(200);
      expect((await (await deliver()).json() as any).replayed).toBe(true);
      expect(scheduler).toHaveBeenCalledTimes(2);
    } finally {
      await db`ALTER TABLE system.webhook_runs ADD COLUMN reason_code text, ADD COLUMN error_detail jsonb`;
    }
  });
});
