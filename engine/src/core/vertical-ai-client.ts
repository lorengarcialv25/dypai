/**
 * HTTP client for the vertical AI bag. Not wired into managed AI yet (DYP-564).
 *
 * Auth: per-project engine service key + `X-Project-Id`. The API refuses
 * reserve/settle/release against any other project.
 */

import type {
  VerticalAIBalanceResponse,
  VerticalAIClientOptions,
  VerticalAIMutationResponse,
  VerticalAIReleaseRequest,
  VerticalAIReserveRequest,
  VerticalAIReserveResponse,
  VerticalAISettleRequest,
} from "./vertical-ai-types";

const DEFAULT_TIMEOUT_MS = 5000;

export class VerticalAIClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "VerticalAIClientError";
  }
}

export function verticalAIBaseUrl(apiUrl: string): string {
  return `${apiUrl.replace(/\/+$/, "")}/internal/v1/vertical-ai`;
}

async function request<T>(
  options: VerticalAIClientOptions,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${verticalAIBaseUrl(options.apiUrl)}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        "X-Project-Id": options.projectId,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new VerticalAIClientError(
        `vertical AI ${method} ${path} failed (${response.status})`,
        response.status,
        payload,
      );
    }
    return payload as T;
  } finally {
    clearTimeout(timeout);
  }
}

export function reserveVerticalAI(
  options: VerticalAIClientOptions,
  input: VerticalAIReserveRequest,
): Promise<VerticalAIReserveResponse> {
  return request(options, "POST", "/reserve", {
    ...input,
    project_id: input.project_id ?? options.projectId,
  });
}

export function settleVerticalAI(
  options: VerticalAIClientOptions,
  input: VerticalAISettleRequest,
): Promise<VerticalAIMutationResponse> {
  return request(options, "POST", "/settle", {
    ...input,
    project_id: input.project_id ?? options.projectId,
  });
}

export function releaseVerticalAI(
  options: VerticalAIClientOptions,
  input: VerticalAIReleaseRequest,
): Promise<VerticalAIMutationResponse> {
  return request(options, "POST", "/release", {
    ...input,
    project_id: input.project_id ?? options.projectId,
  });
}

export function getVerticalAIBalance(
  options: VerticalAIClientOptions,
): Promise<VerticalAIBalanceResponse> {
  return request(options, "GET", `/balance?project_id=${encodeURIComponent(options.projectId)}`);
}
