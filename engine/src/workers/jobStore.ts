import { redisClient } from "../core/redis";
import { getSettings } from "../core/config";

export type JobStatus = "queued" | "running" | "completed" | "failed" | "timeout" | "cancelled";

export type JobRecord = {
  id: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  heartbeatAt?: string;
  cancelRequestedAt?: string;
  cancelReason?: string;
  endpointName?: string;
  workflowId?: string;
  projectId?: string;
  executionId?: string;
  workerPid?: number;
  workerMode?: "inline" | "local" | "distributed";
  result?: any;
  error?: string;
  /** Structured failure reason (DYP-266): `expect_failed` when the flow's `.expect(...)` did not hold. */
  reasonCode?: string;
  /** `{ expect_result }` for expectation failures; redacted and bounded. */
  errorDetail?: Record<string, unknown>;
};

type JobInit = Pick<JobRecord, "id"> & Partial<
  Pick<JobRecord, "endpointName" | "workflowId" | "projectId" | "executionId">
>;

type RunningJobMeta = Partial<
  Pick<JobRecord, "executionId" | "workerPid" | "workerMode">
>;

type CancellationMarker = {
  at: string;
  reason?: string;
};

const settings = getSettings();
const TTL_SECONDS = Math.max(60, Math.floor((settings.JOB_RESULT_TTL_SECONDS || 3600)));

const memoryStore = new Map<string, JobRecord>();

const nowIso = () => new Date().toISOString();

const getRedis = () => redisClient.getClient();

const jobKey = (jobId: string) => `job:${jobId}`;
const cancelKey = (jobId: string) => `job:${jobId}:cancel_requested`;
const heartbeatKey = (jobId: string) => `job:${jobId}:heartbeat`;

const setRecord = async (record: JobRecord) => {
  const redis = getRedis();
  if (redis) {
    await redis.setex(jobKey(record.id), TTL_SECONDS, JSON.stringify(record));
    return;
  }
  memoryStore.set(record.id, record);
};

const getBaseRecord = async (jobId: string): Promise<JobRecord | null> => {
  const redis = getRedis();
  if (redis) {
    const raw = await redis.get(jobKey(jobId));
    return raw ? (JSON.parse(raw) as JobRecord) : null;
  }
  return memoryStore.get(jobId) || null;
};

const getCancellationMarker = async (jobId: string): Promise<CancellationMarker | null> => {
  const redis = getRedis();
  if (redis) {
    const raw = await redis.get(cancelKey(jobId));
    return raw ? (JSON.parse(raw) as CancellationMarker) : null;
  }

  const record = memoryStore.get(jobId);
  if (!record?.cancelRequestedAt) return null;
  return {
    at: record.cancelRequestedAt,
    reason: record.cancelReason,
  };
};

const getHeartbeat = async (jobId: string): Promise<string | null> => {
  const redis = getRedis();
  if (redis) {
    return await redis.get(heartbeatKey(jobId));
  }
  return memoryStore.get(jobId)?.heartbeatAt || null;
};

const deleteHeartbeat = async (jobId: string) => {
  const redis = getRedis();
  if (redis) {
    await redis.del(heartbeatKey(jobId));
    return;
  }

  const record = memoryStore.get(jobId);
  if (record) {
    delete record.heartbeatAt;
    memoryStore.set(jobId, record);
  }
};

const updateRecord = async (
  jobId: string,
  updater: (record: JobRecord, now: string) => void
): Promise<JobRecord | null> => {
  const existing = await getBaseRecord(jobId);
  if (!existing) return null;
  const now = nowIso();
  updater(existing, now);
  existing.updatedAt = now;
  await setRecord(existing);
  return existing;
};

const hydrateTransientFields = async (record: JobRecord | null): Promise<JobRecord | null> => {
  if (!record) return null;

  const [cancellation, heartbeatAt] = await Promise.all([
    getCancellationMarker(record.id),
    getHeartbeat(record.id),
  ]);

  return {
    ...record,
    ...(cancellation ? {
      cancelRequestedAt: cancellation.at,
      cancelReason: cancellation.reason,
    } : {}),
    ...(heartbeatAt ? { heartbeatAt } : {}),
  };
};

export const createJob = async (input: string | JobInit): Promise<JobRecord> => {
  const init = typeof input === "string" ? { id: input } : input;
  const record: JobRecord = {
    id: init.id,
    status: "queued",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    endpointName: init.endpointName,
    workflowId: init.workflowId,
    projectId: init.projectId,
    executionId: init.executionId,
  };
  await setRecord(record);
  return record;
};

export const updateJobStatus = async (jobId: string, status: JobStatus) => {
  await updateRecord(jobId, (record, now) => {
    record.status = status;
    if (status === "running" && !record.startedAt) {
      record.startedAt = now;
    }
    if (status === "completed" || status === "failed" || status === "timeout" || status === "cancelled") {
      record.finishedAt = now;
    }
  });
};

export const markJobRunning = async (jobId: string, meta: RunningJobMeta = {}) => {
  await updateRecord(jobId, (record, now) => {
    record.status = "running";
    record.startedAt = record.startedAt || now;
    if (meta.executionId) record.executionId = meta.executionId;
    if (meta.workerPid !== undefined) record.workerPid = meta.workerPid;
    if (meta.workerMode) record.workerMode = meta.workerMode;
  });
  await touchJobHeartbeat(jobId);
};

export const completeJob = async (jobId: string, result: any) => {
  await updateRecord(jobId, (record, now) => {
    record.status = "completed";
    record.result = result;
    record.finishedAt = now;
  });
  await deleteHeartbeat(jobId);
};

export const failJob = async (
  jobId: string,
  error: string,
  status: JobStatus = "failed",
  failure?: { reasonCode?: string; errorDetail?: Record<string, unknown> },
) => {
  await updateRecord(jobId, (record, now) => {
    record.status = status;
    record.error = error;
    record.finishedAt = now;
    if (failure?.reasonCode) record.reasonCode = failure.reasonCode;
    if (failure?.errorDetail) record.errorDetail = failure.errorDetail;
  });
  await deleteHeartbeat(jobId);
};

export const touchJobHeartbeat = async (jobId: string, at: string = nowIso()) => {
  const redis = getRedis();
  if (redis) {
    await redis.setex(heartbeatKey(jobId), TTL_SECONDS, at);
    return;
  }

  const existing = memoryStore.get(jobId);
  if (!existing) return;
  existing.heartbeatAt = at;
  existing.updatedAt = at;
  memoryStore.set(jobId, existing);
};

export const requestJobCancellation = async (jobId: string, reason: string = "Cancellation requested") => {
  const at = nowIso();
  const redis = getRedis();
  if (redis) {
    await redis.setex(cancelKey(jobId), TTL_SECONDS, JSON.stringify({ at, reason } satisfies CancellationMarker));
  } else {
    const existing = memoryStore.get(jobId);
    if (existing) {
      existing.cancelRequestedAt = at;
      existing.cancelReason = reason;
      existing.updatedAt = at;
      memoryStore.set(jobId, existing);
    }
  }

  await updateRecord(jobId, (record, now) => {
    record.cancelRequestedAt = at;
    record.cancelReason = reason;
    if (record.status === "queued") {
      record.status = "cancelled";
      record.finishedAt = now;
      record.error = reason;
    }
  });
};

export const isJobCancellationRequested = async (jobId: string): Promise<boolean> => {
  const cancellation = await getCancellationMarker(jobId);
  if (cancellation) return true;
  const record = await getBaseRecord(jobId);
  return record?.status === "cancelled";
};

export const cancelJob = async (jobId: string, reason: string = "Job cancelled") => {
  await requestJobCancellation(jobId, reason);
  await failJob(jobId, reason, "cancelled");
};

export const getJob = async (jobId: string): Promise<JobRecord | null> => {
  const record = await getBaseRecord(jobId);
  return hydrateTransientFields(record);
};
