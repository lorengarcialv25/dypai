import { databaseInfrastructureCause } from "../core/database-infrastructure-error";
import {
  EXPECT_FAILED_REASON,
  ExpectationFailedError,
  ExpectationPreflightError,
  describeRunFailure,
  isExpectationError,
  type ExpectResult,
  type RunFailureDetails,
} from "../workflow/expectations";

export { describeRunFailure };
export type { RunFailureDetails };

/** camelCase twin of RunFailureDetails for job records and job results. */
export type JobFailureDetails = {
  reasonCode?: string;
  errorDetail?: Record<string, unknown>;
};

export function describeJobFailure(error: unknown): JobFailureDetails {
  const failure = describeRunFailure(error);
  return {
    ...(failure.reason_code ? { reasonCode: failure.reason_code } : {}),
    ...(failure.error_detail ? { errorDetail: failure.error_detail } : {}),
  };
}

/** A job the caller asked to stop. Typed so no message text has to be sniffed. */
export class JobCancelledError extends Error {
  constructor(message = "Job cancelled") {
    super(message);
    this.name = "JobCancelledError";
  }
}

/** The local pool's wall-clock limit expired. */
export class JobTimeoutError extends Error {
  constructor(message = "Job timeout") {
    super(message);
    this.name = "JobTimeoutError";
  }
}

export type JobFailureStatus = "failed" | "cancelled" | "timeout";

/**
 * Terminal job status for an error. Typed errors win: an expectation failure
 * is always `failed` (its id or message may legitimately contain the words
 * "timeout" or "cancelled"), a JobCancelledError / AbortError is `cancelled`,
 * the orchestrator's WorkflowTimeoutError is `timeout`. Only an untyped error
 * falls back to the historical message sniffing.
 */
export function classifyJobFailure(error: unknown): JobFailureStatus {
  if (isExpectationError(error) || databaseInfrastructureCause(isRecord(error) ? error.cause : undefined)) return "failed";
  const name = error && typeof error === "object" ? String((error as { name?: unknown }).name ?? "") : "";
  if (name === "JobCancelledError" || name === "AbortError") return "cancelled";
  if (name === "WorkflowTimeoutError" || name === "JobTimeoutError") return "timeout";
  if (name === "CodeSandboxError" || describeRunFailure(error).error_detail?.cause) return "failed";
  const message = error && typeof error === "object" ? String((error as { message?: unknown }).message ?? "") : String(error ?? "");
  if (message.includes("cancelled")) return "cancelled";
  if (message.includes("timeout")) return "timeout";
  return "failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * A job that failed in another process comes back as plain data. Rebuild the
 * typed error so a caller waiting on the job (sync response, webhook, child
 * run) sees the same `code` / `reason_code` an inline execution would throw.
 */
export function jobResultError(result: { error?: string; reasonCode?: string; errorDetail?: Record<string, unknown> }): Error {
  const message = result.error || "Job failed";
  const expectResult = isRecord(result.errorDetail) ? result.errorDetail.expect_result : undefined;
  if (result.reasonCode === EXPECT_FAILED_REASON && isRecord(expectResult) && Array.isArray(expectResult.failures)) {
    return new ExpectationFailedError(expectResult as unknown as ExpectResult, message);
  }
  if ((result.reasonCode === "expectations_rejected" || result.reasonCode === "expectations_invalid")
    && isRecord(expectResult) && Array.isArray(expectResult.failures)) {
    return new ExpectationPreflightError(expectResult as unknown as ExpectResult, message);
  }
  const error = new Error(message);
  const cause = result.errorDetail?.cause;
  const infrastructure = databaseInfrastructureCause(cause);
  if (infrastructure) {
    error.name = "DatabaseInfrastructureError";
    Object.assign(error, { code: infrastructure.code, cause: infrastructure, retryable: false });
    return error;
  }
  if (isExpectationError(cause)) {
    error.name = "CodeSandboxError";
    error.cause = describeRunFailure({ cause }).error_detail!.cause;
  }
  return error;
}
