import { describe, it, expect, beforeEach, mock } from "bun:test";

mock.module("../../core/redis", () => ({
  redisClient: {
    getClient: () => null,
  },
}));

const {
  createJob,
  getJob,
  markJobRunning,
  requestJobCancellation,
  isJobCancellationRequested,
  touchJobHeartbeat,
  completeJob,
} = await import("../jobStore");

describe("jobStore", () => {
  beforeEach(() => {
    // Tests use unique job IDs, so no shared reset is required.
  });

  it("stores metadata when a job is created", async () => {
    const jobId = `job-${crypto.randomUUID()}`;

    await createJob({
      id: jobId,
      endpointName: "users/create",
      workflowId: "wf_1",
      projectId: "proj_1",
      executionId: "exec_1",
    });

    const job = await getJob(jobId);

    expect(job).not.toBeNull();
    expect(job?.status).toBe("queued");
    expect(job?.endpointName).toBe("users/create");
    expect(job?.workflowId).toBe("wf_1");
    expect(job?.projectId).toBe("proj_1");
    expect(job?.executionId).toBe("exec_1");
  });

  it("marks running jobs with worker metadata and heartbeat", async () => {
    const jobId = `job-${crypto.randomUUID()}`;
    await createJob(jobId);

    await markJobRunning(jobId, {
      executionId: "exec_running",
      workerMode: "distributed",
      workerPid: 4321,
    });

    const job = await getJob(jobId);

    expect(job?.status).toBe("running");
    expect(job?.executionId).toBe("exec_running");
    expect(job?.workerMode).toBe("distributed");
    expect(job?.workerPid).toBe(4321);
    expect(typeof job?.startedAt).toBe("string");
    expect(typeof job?.heartbeatAt).toBe("string");
  });

  it("marks queued jobs as cancelled when cancellation is requested", async () => {
    const jobId = `job-${crypto.randomUUID()}`;
    await createJob(jobId);

    await requestJobCancellation(jobId, "User requested cancellation");

    const job = await getJob(jobId);

    expect(await isJobCancellationRequested(jobId)).toBe(true);
    expect(job?.status).toBe("cancelled");
    expect(typeof job?.cancelRequestedAt).toBe("string");
    expect(job?.cancelReason).toBe("User requested cancellation");
  });

  it("keeps running status but records cancellation request for active jobs", async () => {
    const jobId = `job-${crypto.randomUUID()}`;
    await createJob(jobId);
    await markJobRunning(jobId, { workerMode: "local", workerPid: 111 });

    await requestJobCancellation(jobId, "Timeout upstream");

    const job = await getJob(jobId);

    expect(job?.status).toBe("running");
    expect(typeof job?.cancelRequestedAt).toBe("string");
    expect(job?.cancelReason).toBe("Timeout upstream");
  });

  it("clears heartbeat and stores result when a job completes", async () => {
    const jobId = `job-${crypto.randomUUID()}`;
    await createJob(jobId);
    await markJobRunning(jobId, { workerMode: "local", workerPid: 222 });
    await touchJobHeartbeat(jobId);

    await completeJob(jobId, { ok: true });

    const job = await getJob(jobId);

    expect(job?.status).toBe("completed");
    expect(job?.result).toEqual({ ok: true });
    expect(typeof job?.finishedAt).toBe("string");
    expect(job?.heartbeatAt).toBeUndefined();
  });
});
