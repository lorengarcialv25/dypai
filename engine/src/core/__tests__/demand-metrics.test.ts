import { expect, test } from "bun:test";
import { SqlMetrics } from "../sql-metrics";
import { SqlAdmission } from "../sql-admission";
import { createDemandMiddleware } from "../../middleware/demand-metrics";
import { Hono } from "hono";

test("acquisition measures queue residence once, including timeout and immediate rejection", async () => {
  const metrics = new SqlMetrics();
  const bucket = metrics.forProject("app", "org");
  const gate = new SqlAdmission(1, 10, 1, undefined, kind => bucket.errors[kind]++,
    (seconds, outcome) => metrics.observeAcquire(bucket, seconds, outcome));
  const release = await gate.acquire();
  const queued = gate.acquire();
  await expect(gate.acquire()).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
  await expect(queued).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
  release();
  const output = metrics.render([]);
  expect(output).toContain('outcome="admitted"} 1\n');
  expect(output).toContain('outcome="failed"} 2\n');
  expect(output).toContain('kind="acquire_timeout"} 1\n');
  expect(output).toContain('kind="queue_full"} 1\n');
  expect(bucket.acquire.failed.sum).toBeGreaterThanOrEqual(0.009);
});

test("resolved HTTP demand includes gate rejection, separates drafts, and releases in-flight", async () => {
  const metrics = new SqlMetrics();
  const app = new Hono<{ Variables: { project: { projectId: string; config: { organization_id: string }; draftMode: boolean } } }>();
  app.use("*", async (c, next) => { c.set("project", { projectId: "app", config: { organization_id: "org" }, draftMode: true }); await next(); });
  app.use("*", createDemandMiddleware(metrics));
  app.get("/rejected", c => c.json({ error: "gate" }, 429));
  await app.request("/rejected");
  const output = metrics.render([]);
  expect(output).toContain('environment="draft"} 1\n');
  expect(output).toContain('environment="draft",status_class="4xx"} 1\n');
  expect(output).toContain('dypai_engine_http_inflight{project_id="app",organization_id="org",environment="draft"} 0\n');
  expect(output).not.toContain("rejected");
});

test("scheduled lateness uses BullMQ occurrence time and leaves unknown due times unmeasured", () => {
  const metrics = new SqlMetrics(), bucket = metrics.forProject("app", "org");
  metrics.observeScheduleArrival(bucket, "schedule-a", "repeat:schedule:schedule-a:1710000000000", 1710000002500);
  metrics.observeScheduleArrival(bucket, "schedule-a", "manual-job", 1710000002500);
  const output = metrics.render([]);
  expect(output).toContain('dypai_engine_schedule_due_delay_seconds_count{project_id="app",organization_id="org"} 1\n');
  expect(output).toContain('dypai_engine_schedule_due_delay_seconds_sum{project_id="app",organization_id="org"} 2.5\n');
  expect(output).toContain('dypai_engine_schedule_due_unknown_total{project_id="app",organization_id="org"} 1\n');
});

test("resolved HTTP demand includes failure while creating the project pool", async () => {
  const metrics = new SqlMetrics();
  const app = new Hono<{ Variables: { project: { projectId: string; config: { organization_id: string }; draftMode: boolean } } }>();
  const measure = createDemandMiddleware(metrics);
  app.use("*", async (c) => {
    c.set("project", { projectId: "app", config: { organization_id: "org" }, draftMode: false });
    return measure(c, async () => { throw new Error("DB_POOL_TIMEOUT: pool_capacity"); });
  });
  app.onError((_error, c) => c.json({ error: "DB_POOL_TIMEOUT" }, 500));
  expect((await app.request("/api/rejected")).status).toBe(500);
  const output = metrics.render([]);
  expect(output).toContain('dypai_engine_http_requests_total{project_id="app",organization_id="org",environment="live"} 1\n');
  expect(output).toContain('environment="live",status_class="5xx"} 1\n');
  expect(output).toContain('dypai_engine_http_inflight{project_id="app",organization_id="org",environment="live"} 0\n');
});
