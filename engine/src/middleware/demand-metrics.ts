import type { Context, Next } from "hono";
import { projectDemandMetrics, type SqlMetrics } from "../core/sql-metrics";
export function createDemandMiddleware(metrics: SqlMetrics = projectDemandMetrics) {
  return async (c: Context, next: Next) => {
    const project = c.get("project");
    if (!project) return next();
    const bucket = metrics.forProject(project.projectId, project.config.organization_id);
    const http = bucket.http[project.draftMode ? "draft" : "live"];
    http.started++; http.active++;
    let failed = false;
    try { await next(); }
    catch (error) { failed = true; throw error; }
    finally {
      http.active--;
      const status = failed || c.error ? 500 : c.res.status;
      http.responses[Math.max(0, Math.min(4, Math.floor(status / 100) - 1))]++;
    }
  };
}
