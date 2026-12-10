import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import postgres from "postgres";
import { sql, requestSqlStorage } from "../db";
import { withScheduleMutation, ScheduleMutationBusyError } from "../schedule-mutation";
import { reconcileProjectSchedules, syncScheduleById, setScheduleActiveState } from "../schedules";
import * as queue from "../../workers/queue";
import { executeWorkerPayload, startScheduleRunIfNeeded } from "../../workers/runtime";
import { orchestrator } from "../../workflow/orchestrator";

// A disposable DB and queue, never a developer/project database. Example:
// DYP411_LOCAL_INTEGRATION=1 DATABASE_URL=postgres://postgres:...@127.0.0.1:55441/dyp411_local
// REDIS_URL=redis://127.0.0.1:56411 PROJECT_ID=11111111-1111-4111-8111-111111111111 WORKER_MODE=distributed
const enabled = process.env.DYP411_LOCAL_INTEGRATION === "1";
const P = "11111111-1111-4111-8111-111111111111";
const E = "22222222-2222-4222-8222-222222222222";
const S = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
let other: ReturnType<typeof postgres>;
let executeSpy: ReturnType<typeof spyOn>;
const workflow = { nodes: [], edges: [] };
const payload = async () => (await queue.getQueue().getJobScheduler(`schedule:${S}`))!.template!.data as any;
const suite = enabled ? describe : describe.skip;

suite("DYP-411 real PostgreSQL + BullMQ safety", () => {
  beforeAll(async () => {
    const dbUrl = new URL(process.env.DATABASE_URL!);
    const redisUrl = new URL(process.env.REDIS_URL!);
    if (dbUrl.hostname !== "127.0.0.1" || dbUrl.pathname !== "/dyp411_local" ||
      redisUrl.hostname !== "127.0.0.1" || redisUrl.port !== "56411" || process.env.REDIS_SENTINELS || process.env.CONFIG_DATABASE_URL || process.env.PROJECT_ID !== P) {
      throw new Error("Refusing destructive fixtures outside the explicit DYP411 disposable local services");
    }
    other = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
    await sql`CREATE SCHEMA IF NOT EXISTS system`;
    await sql`CREATE TABLE IF NOT EXISTS system.endpoints (id uuid PRIMARY KEY, name text, is_active boolean, workflow_code jsonb)`;
    // Intentionally lacks the newer IR columns, like seven live project DBs.
    await sql`CREATE TABLE IF NOT EXISTS system.schedules (
      id uuid PRIMARY KEY, project_id uuid, endpoint_id uuid REFERENCES system.endpoints(id) ON DELETE CASCADE,
      cron_expression text, timezone text, is_active boolean, payload jsonb DEFAULT '{}',
      version integer DEFAULT 1, scheduler_job_key text, sync_status text DEFAULT 'pending', last_sync_error text,
      last_synced_at timestamptz, updated_at timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW(),
      last_run_at timestamptz, last_status text)`;
    await sql`CREATE TABLE IF NOT EXISTS system.schedule_runs (
      id uuid PRIMARY KEY, schedule_id uuid REFERENCES system.schedules(id) ON DELETE CASCADE,
      endpoint_id uuid REFERENCES system.endpoints(id), scheduled_for timestamptz, status text,
      started_at timestamptz, finished_at timestamptz, error text, job_id text)`;
    executeSpy = spyOn(orchestrator, "executeWorkflow").mockResolvedValue({ ok: true });
  });

  beforeEach(async () => {
    executeSpy.mockClear();
    await sql`DELETE FROM system.schedule_runs`;
    await sql`DELETE FROM system.endpoints`;
    await queue.getQueue().obliterate({ force: true });
    await sql`INSERT INTO system.endpoints VALUES (${E}, 'scheduled-test', TRUE, ${sql.json(workflow)})`;
    await sql`INSERT INTO system.schedules (id, project_id, endpoint_id, cron_expression, timezone, is_active)
      VALUES (${S}, ${P}, ${E}, '*/5 * * * *', 'UTC', TRUE)`;
  });

  afterAll(async () => {
    executeSpy?.mockRestore();
    if (other) {
      await queue.getQueue().obliterate({ force: true });
      await queue.closeQueue();
      await other.end();
      await sql.end();
    }
  });

  test("dry run is read-only; legacy schema supported; lost Redis state recovers despite synced bookkeeping", async () => {
    const dry = await reconcileProjectSchedules({ dryRun: true });
    expect(dry.counts.armed).toBe(1);
    expect(await queue.listArmedSchedules()).toHaveLength(0);
    expect((await sql`SELECT sync_status FROM system.schedules`)[0].sync_status).toBe("pending");
    expect((await reconcileProjectSchedules()).counts.armed).toBe(1);
    const first = (await queue.listArmedSchedules())[0]!;
    expect((await reconcileProjectSchedules()).counts.unchanged).toBe(1);
    expect((await queue.listArmedSchedules())[0]!.next).toBe(first.next);
    await queue.getQueue().removeJobScheduler(`schedule:${S}`);
    expect((await sql`SELECT sync_status FROM system.schedules`)[0].sync_status).toBe("synced");
    expect((await reconcileProjectSchedules()).counts.armed).toBe(1);
  });

  test("orphan cleanup is scoped; single sync cannot delete another project's job", async () => {
    await syncScheduleById(S);
    const p = await payload();
    await queue.upsertScheduleRepeatableJob({ scheduleId: OTHER, cronExpression: '0 * * * *', payload: { ...p, projectId: OTHER } });
    await sql`DELETE FROM system.endpoints WHERE id=${E}`;
    const report = await reconcileProjectSchedules();
    expect(report.counts.orphan_removed).toBe(1);
    expect((await queue.listArmedSchedules()).map(s => s.scheduleId)).toEqual([OTHER]);
    await expect(syncScheduleById(OTHER)).rejects.toThrow("another project");
    expect(await queue.getQueue().getJobScheduler(`schedule:${OTHER}`)).toBeDefined();
  });

  test("a second reconciler cannot enter; ordinary SQL API writes also conflict", async () => {
    await withScheduleMutation(async () => {
      const report = await requestSqlStorage.run(other, () => reconcileProjectSchedules());
      expect(report.locked).toBe(true);
      await expect(other.begin(async tx => {
        await tx`SET LOCAL lock_timeout = '100ms'`;
        await tx`UPDATE system.schedules SET version=version+1 WHERE id=${S}`;
      })).rejects.toMatchObject({ code: "55P03" });
    });
    expect((await reconcileProjectSchedules()).counts.armed).toBe(1);
  });

  test("SQL writer wins: sync reports locked, then uses the committed reactivation", async () => {
    await other.begin(async tx => {
      await tx`UPDATE system.schedules SET is_active=TRUE, version=2 WHERE id=${S}`;
      expect((await reconcileProjectSchedules()).locked).toBe(true);
    });
    await syncScheduleById(S);
    expect((await queue.listArmedSchedules())[0]!.scheduleVersion).toBe(2);
  });

  test("authoritative locked rows repair a Redis version ahead of a restored database", async () => {
    await sql`UPDATE system.schedules SET version=5 WHERE id=${S}`;
    await syncScheduleById(S);
    await sql`UPDATE system.schedules SET version=2 WHERE id=${S}`;
    expect((await reconcileProjectSchedules()).counts.updated).toBe(1);
    expect((await queue.listArmedSchedules())[0]!.scheduleVersion).toBe(2);
  });

  test("delete after enqueue never executes the stored workflow", async () => {
    await syncScheduleById(S);
    const stale = await payload();
    await sql`DELETE FROM system.endpoints WHERE id=${E}`;
    expect(await executeWorkerPayload(stale)).toMatchObject({ reason: "schedule_missing" });
    expect(executeSpy).not.toHaveBeenCalled();
  });

  test("pause after enqueue blocks the old payload; resume arms a fresh version", async () => {
    await syncScheduleById(S);
    const stale = await payload();
    await setScheduleActiveState(S, false);
    expect(await executeWorkerPayload(stale)).toMatchObject({ reason: "schedule_inactive" });
    await setScheduleActiveState(S, true);
    expect(await executeWorkerPayload(stale)).toMatchObject({ reason: "schedule_stale" });
    await executeWorkerPayload(await payload());
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  test("workflow changes without a stored hash are detected; unchanged legacy payloads still work", async () => {
    await syncScheduleById(S);
    const stale = await payload();
    delete stale.data.__trigger__.schedule_version;
    delete stale.data.__trigger__.workflow_hash;
    await executeWorkerPayload(stale);
    await sql`UPDATE system.endpoints SET workflow_code=${sql.json({ ...workflow, metadata: { revision: 2 } })} WHERE id=${E}`;
    expect(await executeWorkerPayload(stale)).toMatchObject({ reason: "schedule_stale" });
    expect((await reconcileProjectSchedules()).counts.updated).toBe(1);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  test("bookkeeping DB failure prevents all workflow side effects", async () => {
    await syncScheduleById(S);
    const p = await payload();
    await sql`ALTER TABLE system.schedule_runs RENAME TO schedule_runs_offline`;
    try {
      await expect(executeWorkerPayload(p)).rejects.toMatchObject({ code: "42P01" });
      expect(executeSpy).not.toHaveBeenCalled();
    } finally { await sql`ALTER TABLE system.schedule_runs_offline RENAME TO schedule_runs`; }
    await executeWorkerPayload(p);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  test("duplicate successful occurrence is skipped; ambiguous admitted occurrence is not replayed", async () => {
    await syncScheduleById(S);
    const p = await payload();
    await executeWorkerPayload(p, { jobId: "same-occurrence" });
    expect(await executeWorkerPayload(p, { jobId: "same-occurrence" })).toMatchObject({ reason: "schedule_already_completed" });
    await startScheduleRunIfNeeded(p, "crashed-after-admission");
    await expect(executeWorkerPayload(p, { jobId: "crashed-after-admission" })).rejects.toThrow("prior effects");
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  test("partial Redis error is reported, SQL locks release, next pass recovers", async () => {
    const fail = spyOn(queue, "upsertScheduleRepeatableJob").mockRejectedValue(new Error("Redis unavailable"));
    try { expect((await reconcileProjectSchedules()).counts.error).toBe(1); }
    finally { fail.mockRestore(); }
    expect((await reconcileProjectSchedules()).counts.armed).toBe(1);
  });

  test("a permanently invalid cron does not starve later healthy schedules", async () => {
    await sql`UPDATE system.schedules SET cron_expression='invalid cron', created_at=NOW()-INTERVAL '1 day' WHERE id=${S}`;
    await sql`INSERT INTO system.schedules (id, project_id, endpoint_id, cron_expression, timezone, is_active)
      VALUES (${OTHER}, ${P}, ${E}, '*/5 * * * *', 'UTC', TRUE)`;
    const report = await reconcileProjectSchedules();
    expect(report.counts.error).toBe(1);
    expect(report.counts.armed).toBe(1);
    expect((await queue.listArmedSchedules()).map(s => s.scheduleId)).toEqual([OTHER]);
    expect((await reconcileProjectSchedules()).counts.unchanged).toBe(1);
  });

  test("aborted owner releases SQL locks and cannot release a successor's lock", async () => {
    await expect(withScheduleMutation(async () => { throw new Error("owner crashed"); })).rejects.toThrow("owner crashed");
    await withScheduleMutation(async () => {
      expect((await requestSqlStorage.run(other, () => reconcileProjectSchedules())).locked).toBe(true);
    });
    expect((await reconcileProjectSchedules()).locked).toBe(false);
  });

  test("concurrent delivery of the same occurrence admits only one worker", async () => {
    await syncScheduleById(S);
    const p = await payload();
    const results = await Promise.allSettled([
      startScheduleRunIfNeeded(p, "concurrent-occurrence"),
      startScheduleRunIfNeeded(p, "concurrent-occurrence"),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect((await sql`SELECT count(*)::integer AS n FROM system.schedule_runs WHERE job_id='concurrent-occurrence'`)[0].n).toBe(1);
  });

  test("real BullMQ delivery rejects a job enqueued before a pause", async () => {
    await syncScheduleById(S);
    const job = await queue.getQueue().add("workflow", await payload());
    await sql`UPDATE system.schedules SET is_active=FALSE, version=version+1 WHERE id=${S}`;
    const worker = queue.createWorkerProcessor(async job => ({
      success: true, result: await executeWorkerPayload(job.data, { jobId: job.id }), durationMs: 0,
    }), 1);
    try {
      const result = await queue.waitForJob(job, 5000);
      expect(result.result).toMatchObject({ reason: "schedule_inactive" });
      expect(executeSpy).not.toHaveBeenCalled();
    } finally { await worker.close(); }
  });

  test("real Redis stall fails promptly, releases SQL locks, and recovers on the next pass", async () => {
    await syncScheduleById(S); // control connection is already ready
    const redis = await queue.getQueue().client;
    await redis.call("CLIENT", "PAUSE", "2500", "ALL");
    const started = Date.now();
    await expect(reconcileProjectSchedules()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4000);
    await other`UPDATE system.schedules SET version=version+1 WHERE id=${S}`;
    await new Promise(resolve => setTimeout(resolve, 600));
    expect((await reconcileProjectSchedules()).counts.updated).toBe(1);
  }, 10000);

  test("a real control-plane query failure is not returned as project-not-found", async () => {
    await syncScheduleById(S);
    const child = Bun.spawn({
      cmd: ["bun", "--no-env-file", "--eval", `
        const {getProjectConfig} = await import('./src/core/project-config.ts');
        let rejected=0;
        for(let i=0;i<2;i++) {
          try { await getProjectConfig('${P}'); }
          catch(e) { if(String(e.message).includes('temporarily unavailable')) rejected++; }
        }
        console.log('REJECTED='+rejected); process.exit(rejected===2?0:1);
      `],
      cwd: new URL("../../../", import.meta.url).pathname,
      // The fixture DB deliberately has no public.projects/config tables.
      env: { ...process.env, CONFIG_DATABASE_URL: process.env.DATABASE_URL!, REDIS_URL: "", REDIS_SENTINELS: "", PROJECT_ID: "pool" },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(status, err.slice(-500)).toBe(0);
    expect(out).toContain("REJECTED=2");
    expect(await queue.getQueue().getJobScheduler(`schedule:${S}`)).toBeDefined();
  });

  test("Redis unavailable on a cold connection fails without holding SQL locks indefinitely", async () => {
    const started = Date.now();
    const child = Bun.spawn({
      cmd: ["bun", "--no-env-file", "--eval", `
        const {reconcileProjectSchedules} = await import('./src/core/schedules.ts');
        try { await reconcileProjectSchedules(); process.exit(1); }
        catch { process.exit(0); }
      `],
      cwd: new URL("../../../", import.meta.url).pathname,
      env: { ...process.env, REDIS_URL: "redis://127.0.0.1:56412", REDIS_SENTINELS: "" },
      stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill(), 6000);
    try {
      const [status] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(status).toBe(0);
      expect(Date.now() - started).toBeLessThan(4000);
      await other`UPDATE system.schedules SET version=version+1 WHERE id=${S}`;
    } finally { clearTimeout(timer); }
  }, 8000);
});
