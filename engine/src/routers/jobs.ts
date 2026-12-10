import { Hono } from "hono";
import { getJob, requestJobCancellation } from "../workers/jobStore";
import { requireServiceRole } from "../core/security";
import { currentProjectId } from "../core/current-project";

const jobs = new Hono();

/**
 * Tenant isolation (pool mode): a job may only be read/cancelled by its owning
 * project. Only enforced when both the request's project context and the job's
 * projectId are known — legacy jobs without projectId and control-plane calls
 * without a project context keep working unchanged.
 */
export const canAccessJob = (job: { projectId?: string }): boolean => {
  const current = currentProjectId();
  if (!current || !job.projectId) return true;
  return job.projectId === current;
};

jobs.use("/api/v0/jobs/*", async (c, next) => {
  try {
    requireServiceRole(c.req.header("Authorization"));
    await next();
  } catch (error: any) {
    return c.json({ error: error.message || "Authentication required" }, 401);
  }
});

jobs.get("/api/v0/jobs/:job_id", async (c) => {
  const jobId = c.req.param("job_id");
  const job = await getJob(jobId);
  if (!job || !canAccessJob(job)) return c.json({ error: "Job not found" }, 404);
  return c.json(job);
});

jobs.post("/api/v0/jobs/:job_id/cancel", async (c) => {
  const jobId = c.req.param("job_id");
  const existing = await getJob(jobId);
  if (!existing || !canAccessJob(existing)) return c.json({ error: "Job not found" }, 404);

  await requestJobCancellation(jobId, "Cancellation requested via jobs API");
  const updated = await getJob(jobId);

  return c.json({
    success: true,
    job_id: jobId,
    cancellation_requested: true,
    status: updated?.status || existing.status,
  });
});

export default jobs;
