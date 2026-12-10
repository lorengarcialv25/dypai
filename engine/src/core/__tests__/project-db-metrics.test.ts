import { expect, test } from "bun:test";

test("real project pool eviction preserves error counters and uses resolved ownership", () => {
  // Isolate config and module mocks from the rest of the suite. Native clients
  // target only refused loopback port 1, never a working database.
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", String.raw`
    import { expect } from "bun:test";
    process.env.PROJECT_DB_MAX_POOLS = "1";
    process.env.PROJECT_DB_POOL_MAX = "1";
    const { getProjectDb, closeProjectDb, getProjectDbMetrics } = await import("./project-db");
    const url = "postgres://fixture:fixture@127.0.0.1:1/fixture";
    try {
      const first = getProjectDb("metrics-first", url, "org-first");
      await expect(Promise.resolve(first.unsafe("SELECT 1"))).rejects.toBeDefined();
      getProjectDb("metrics-second", url, "org-second"); // evicts idle first
      expect(getProjectDbMetrics()).toContain('project_id="metrics-first",organization_id="org-first",kind="operation"} 1\n');
      expect(getProjectDbMetrics()).toContain('dypai_engine_sql_active_operations{project_id="metrics-first",organization_id="org-first"} 0\n');
      const recreated = getProjectDb("metrics-first", url, "org-first");
      await expect(Promise.resolve(recreated.unsafe("SELECT 1"))).rejects.toBeDefined();
      expect(getProjectDbMetrics()).toContain('project_id="metrics-first",organization_id="org-first",kind="operation"} 2\n');
      await closeProjectDb("metrics-first");
      expect(getProjectDbMetrics()).toContain('dypai_engine_sql_waiting_operations{project_id="metrics-first",organization_id="org-first"} 0\n');
    } finally { await closeProjectDb("metrics-first"); await closeProjectDb("metrics-second"); }
    process.exit(0); // project-db's production eviction interval stays registered
  `], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PROJECT_ID: "dypai-test" },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
