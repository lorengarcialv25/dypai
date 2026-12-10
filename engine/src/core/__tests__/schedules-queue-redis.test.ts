import { describe, expect, test } from "bun:test";

// DYP-411 — real BullMQ against a local Redis, in a child process so the
// engine settings (REDIS_URL, WORKER_MODE, PROJECT_ID) are read at import.
// Skipped when no Redis is reachable.
const redisUrl = process.env.DYP411_TEST_REDIS_URL || "redis://127.0.0.1:56379";

async function reachable() {
  const { default: Redis } = await import("ioredis");
  const probe = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 500, retryStrategy: () => null });
  try { await probe.connect(); await probe.ping(); return true; } catch { return false; } finally { probe.disconnect(); }
}

const script = String.raw`
const { upsertScheduleRepeatableJob, removeScheduleRepeatableJob, listArmedSchedules, getQueue, closeQueue } = await import("./src/workers/queue.ts");
const q = getQueue();
await q.obliterate({ force: true }).catch(() => null);
const P = "11111111-1111-1111-1111-111111111111";
const payload = (version, hash) => ({ endpointName: "e", workflow: {}, workflowId: "w", projectId: P, identity: {}, priority: 1,
  data: { __trigger__: { source: "schedule", schedule_id: "s1", schedule_version: version, workflow_hash: hash } } });
const out = {};
const k1 = await upsertScheduleRepeatableJob({ scheduleId: "s1", cronExpression: "*/5 * * * *", timezone: "UTC", previousJobKey: null, payload: payload(3, "h1") });
const a = (await listArmedSchedules())[0];
await new Promise((r) => setTimeout(r, 300));
// Same key as previousJobKey: must NOT remove first (would drop the delayed job and open a window).
const k2 = await upsertScheduleRepeatableJob({ scheduleId: "s1", cronExpression: "*/5 * * * *", timezone: "UTC", previousJobKey: k1, payload: payload(3, "h1") });
const b = (await listArmedSchedules())[0];
const delayed = await q.getDelayed();
out.sameKey = k1 === k2 && k1 === "schedule:s1";
out.snapshot = { projectId: b.projectId, scheduleVersion: b.scheduleVersion, workflowHash: b.workflowHash, pattern: b.pattern, tz: b.tz };
out.nextPreserved = a.next === b.next;
out.schedulers = (await listArmedSchedules()).length;
out.delayedJobs = delayed.filter((j) => String(j.id).includes("s1")).length;
// Orphan removal by scheduler id
await upsertScheduleRepeatableJob({ scheduleId: "gone", cronExpression: "*/6 * * * *", timezone: "UTC", previousJobKey: null, payload: payload(1, null) });
out.beforeOrphanRemoval = (await listArmedSchedules()).map((s) => s.scheduleId).sort();
out.removed = await removeScheduleRepeatableJob({ scheduleId: "gone", projectId: P, schedulerJobKey: "schedule:gone" });
out.afterOrphanRemoval = (await listArmedSchedules()).map((s) => s.scheduleId).sort();
// SQL transaction locking is tested against real PostgreSQL in schedules-safety-postgres.test.ts.
await q.obliterate({ force: true }).catch(() => null);
await closeQueue();
const { redisClient } = await import("./src/core/redis.ts");
redisClient.getClient()?.disconnect();
console.log(JSON.stringify(out));
process.exit(0);
`;

// No top-level await here: it changes how bun interleaves the loading of the
// next test file and made an unrelated mock.module() land too late.
describe("schedule queue on real Redis (DYP-411)", () => {
  test("same-key upsert keeps the next fire, snapshots carry markers, scoped orphans are removable", async () => {
    if (!(await reachable())) {
      console.warn(`[schedules-queue-redis] skipped: no Redis at ${redisUrl}`);
      return;
    }
    const root = new URL("../../../", import.meta.url).pathname;
    const proc = Bun.spawn({
      cmd: ["bun", "--no-env-file", "--eval", script],
      cwd: root,
      env: { ...process.env, REDIS_URL: redisUrl, REDIS_SENTINELS: "", WORKER_MODE: "distributed", PROJECT_ID: "dyp411test", LOG_LEVEL: "ERROR" },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const line = stdout.trim().split("\n").filter((l) => l.startsWith("{")).at(-1);
    expect(code, stderr.slice(-800)).toBe(0);
    const out = JSON.parse(line || "{}");
    expect(out.sameKey).toBe(true);
    expect(out.nextPreserved).toBe(true);
    expect(out.schedulers).toBe(1);
    expect(out.delayedJobs).toBe(1);
    expect(out.snapshot).toEqual({ projectId: "11111111-1111-1111-1111-111111111111", scheduleVersion: 3, workflowHash: "h1", pattern: "*/5 * * * *", tz: "UTC" });
    expect(out.beforeOrphanRemoval).toEqual(["gone", "s1"]);
    expect(out.removed).toBe(true);
    expect(out.afterOrphanRemoval).toEqual(["s1"]);
  }, 30_000);
});
