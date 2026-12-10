import { expect, test } from "bun:test";
import { Hono } from "hono";
import { createSqlMetricsRouter } from "../sql-metrics";
import { SqlMetrics } from "../../core/sql-metrics";

test("mounted scrape endpoint requires configured metrics credentials regardless of spoofed host", async () => {
  const metrics = new SqlMetrics(); metrics.forProject("fixture-project", "fixture-org");
  const app = new Hono().route("/metrics", createSqlMetricsRouter("secret", () => metrics.render([])));
  for (const headers of [ {}, { host: "localhost" }, { authorization: "Bearer wrong" },
    { host: "localhost", "x-forwarded-host": "localhost", "x-dypai-metrics-token": "wrong" } ] as Record<string, string>[]) {
    const response = await app.request("/metrics/prometheus", { headers });
    expect(response.status).toBe(404); expect(await response.text()).not.toContain("fixture-project");
  }
  for (const headers of [{ authorization: "Bearer secret" }, { "x-dypai-metrics-token": "secret" }] as Record<string, string>[]) {
    const response = await app.request("/metrics/prometheus", { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain('project_id="fixture-project",organization_id="fixture-org"');
  }
});

test("missing metrics token disables tenant metrics, even on loopback", async () => {
  const app = new Hono().route("/metrics", createSqlMetricsRouter("", () => "sensitive"));
  const response = await app.request("/metrics/prometheus", { headers: { host: "localhost" } });
  expect(response.status).toBe(404); expect(await response.text()).not.toContain("sensitive");
});
