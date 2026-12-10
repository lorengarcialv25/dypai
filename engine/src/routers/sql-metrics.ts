import { Hono } from "hono";
import { isAllowedMetricsRequest } from "../core/metrics-auth";

export function createSqlMetricsRouter(configuredToken: string, render: () => string) {
  const router = new Hono();
  router.get("/prometheus", c => {
    // Tenant labels require explicit authentication even in dev. Do not reuse
    // the aggregate JSON endpoint's legacy Host-only fallback.
    if (!configuredToken.trim() || !isAllowedMetricsRequest({
      configuredToken,
      authorization: c.req.header("authorization"),
      metricsToken: c.req.header("x-dypai-metrics-token"),
    })) return c.json({ error: "not_found" }, 404);
    c.header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    c.header("Cache-Control", "no-store");
    return c.body(render());
  });
  return router;
}
