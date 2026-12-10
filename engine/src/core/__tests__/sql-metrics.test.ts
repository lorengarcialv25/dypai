import { expect, test } from "bun:test";
import { SqlMetrics } from "../sql-metrics";
import { SqlAdmission } from "../sql-admission";

test("gauges follow admission, disappear to zero on eviction, and counters survive recreation", async () => {
  const metrics = new SqlMetrics(2);
  const bucket = metrics.forProject("project-a", "org-a");
  const admission = new SqlAdmission(1, 1000, 1, undefined, kind => bucket.errors[kind]++);
  const sources = [{ admission, metrics: bucket }];
  const release = await admission.acquire(); const waiting = admission.acquire();
  const active = 'dypai_engine_sql_active_operations{project_id="project-a",organization_id="org-a"}';
  const queued = 'dypai_engine_sql_waiting_operations{project_id="project-a",organization_id="org-a"}';
  expect(metrics.render(sources)).toContain(`${active} 1\n`);
  expect(metrics.render(sources)).toContain(`${queued} 1\n`);
  await expect(admission.acquire()).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
  release(); (await waiting)(); await admission.close();
  const output = metrics.render([]);
  expect(output).toContain(`${active} 0\n`); expect(output).toContain(`${queued} 0\n`);
  expect(output).toContain('kind="queue_full"} 1\n');
  expect(metrics.forProject("project-a", "org-a")).toBe(bucket);
  expect(metrics.forProject("project-a", "org-b")).not.toBe(bucket);
});

test("identity budget aggregates excess projects without evicting or resetting counters", () => {
  const metrics = new SqlMetrics(1);
  metrics.forProject("first", "org").errors.operation++;
  const overflow = metrics.forProject("second", "org"); overflow.errors.operation++;
  expect(metrics.forProject("third", "another-org")).toBe(overflow);
  const output = metrics.render([{ metrics: overflow, admission: { active: 2, waiting: 3 } },
    { metrics: overflow, admission: { active: 1, waiting: 2 } }]);
  expect(output).toContain('dypai_engine_sql_active_operations{project_id="__overflow__",organization_id="__overflow__"} 3\n');
  expect(output).toContain('dypai_engine_sql_waiting_operations{project_id="__overflow__",organization_id="__overflow__"} 5\n');
  expect(output).not.toContain('project_id="second"'); expect(output).not.toContain('project_id="third"');
  expect(output).toContain('project_id="first",organization_id="org",kind="operation"} 1\n');
});

test("labels cannot inject exposition lines and long identity values are bounded", () => {
  const metrics = new SqlMetrics(2);
  metrics.forProject('a"\nFAKE 1', "x".repeat(1000));
  const output = metrics.render([]);
  expect(output).not.toContain("\nFAKE"); expect(output).not.toContain("x".repeat(1000));
  expect(output).toContain('project_id="__unknown__",organization_id="__unknown__"');
});

test("every scrape includes a fresh snapshot timestamp even with no projects", async () => {
  const metrics = new SqlMetrics();
  const before = Date.now() / 1000;
  const sample = (output: string) => Number(output.match(/^dypai_engine_metrics_snapshot_timestamp_seconds (\S+)$/m)?.[1]);
  const first = sample(metrics.render([]));
  expect(first).toBeGreaterThanOrEqual(before);
  expect(first).toBeLessThanOrEqual(Date.now() / 1000);
  await Bun.sleep(5);
  expect(sample(metrics.render([]))).toBeGreaterThan(first);
});
