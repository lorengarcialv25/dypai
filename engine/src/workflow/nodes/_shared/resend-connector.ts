import { callConnector, type ConnectorResponse, type ConnectorSpec } from "../../connector-runtime";

// Shared Resend transport used by both the `resend` (bring-your-own key) node
// and the `dypai_mail` (platform-managed key) node. The connector runtime
// handles auth, retry, timeout and the SSRF host guard.
//
// The error label varies per operation ("Resend error" vs "Resend batch
// error"), so isError is built per call to preserve the exact message format:
// `${label} (${status}): ${body.message || JSON.stringify(body)}`.
export const RESEND_BASE: Omit<ConnectorSpec, "isError"> = {
  name: "Resend",
  baseUrl: "https://api.resend.com",
  auth: { type: "bearer", field: "apiKey" },
  defaultHeaders: { "Content-Type": "application/json" },
};

/**
 * Optional per-call transport settings. Every field is optional and the
 * defaults reproduce the historical behaviour exactly, so callers that pass
 * nothing (the `resend` node) are unaffected.
 */
export interface ResendCallOptions {
  /** Extra request headers, e.g. `{ "Idempotency-Key": "<key>" }`. */
  headers?: Record<string, string>;
  /** Cancellation from the caller (typically the workflow's abort signal). */
  abortSignal?: AbortSignal;
  /**
   * Absolute budget in ms for the whole call, retries included. When set, the
   * call aborts once it is spent and no attempt may outlive it.
   */
  deadlineMs?: number;
  /**
   * Custom message for a failed response. Return null to fall back to the
   * default `${errorLabel} (${status}): …` format.
   */
  describeError?: (res: ConnectorResponse) => string | null;
}

function combineSignals(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => Boolean(s));
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

export async function resendApi(
  apiKey: string,
  method: string,
  path: string,
  body: any,
  errorLabel: string,
  options: ResendCallOptions = {},
): Promise<any> {
  // HTTP status of a failed response, exposed on the thrown error as `status`
  // so callers can tell a definitive rejection from an ambiguous failure
  // (transport errors and timeouts carry no status). The message is unchanged.
  let failedStatus: number | undefined;
  const spec: ConnectorSpec = {
    ...RESEND_BASE,
    isError: (res) => {
      if (res.ok) return null;
      failedStatus = res.status;
      const custom = options.describeError?.(res);
      if (custom) return custom;
      const d = res.body;
      const detail = (d && typeof d === "object" && d.message) || JSON.stringify(d);
      return `${errorLabel} (${res.status}): ${detail}`;
    },
  };

  const deadlineMs = options.deadlineMs && options.deadlineMs > 0 ? options.deadlineMs : undefined;
  const abortSignal = combineSignals([
    options.abortSignal,
    deadlineMs ? AbortSignal.timeout(deadlineMs) : undefined,
  ]);

  try {
    return await callConnector(
      spec,
      {
        method,
        path,
        body,
        ...(options.headers ? { headers: options.headers } : {}),
        // A single attempt can never be longer than the whole budget.
        ...(deadlineMs ? { timeoutMs: deadlineMs } : {}),
        ...(abortSignal ? { abortSignal } : {}),
      },
      { apiKey },
    );
  } catch (error) {
    if (failedStatus !== undefined && error instanceof Error) {
      (error as Error & { status?: number }).status = failedStatus;
    }
    throw error;
  }
}
