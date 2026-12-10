import { getSettings } from "../core/config";
import type { WorkerPayload } from "./protocol";

const WORKFLOW_TIMEOUT_GRACE_MS = 5_000;

const settings = getSettings();

function timeoutSecondsFromPayload(payload: WorkerPayload): number | null {
  const workflowTimeout = Number(payload.workflow?.timeout_seconds);
  if (Number.isFinite(workflowTimeout) && workflowTimeout > 0) return workflowTimeout;

  const planTimeout = Number(payload.projectConfig?.workflow_timeout_seconds);
  if (Number.isFinite(planTimeout) && planTimeout > 0) return planTimeout;

  return null;
}

export function jobWaitTimeoutMs(payload: WorkerPayload): number {
  const workflowTimeoutSeconds = timeoutSecondsFromPayload(payload);
  if (!workflowTimeoutSeconds) return settings.JOB_TIMEOUT_MS;

  return Math.max(
    settings.JOB_TIMEOUT_MS,
    Math.ceil(workflowTimeoutSeconds * 1000) + WORKFLOW_TIMEOUT_GRACE_MS,
  );
}
