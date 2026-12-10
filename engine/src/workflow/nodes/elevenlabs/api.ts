import { callConnector, type ConnectorSpec } from "../../connector-runtime";
import { MAX_AUDIO_BYTES, readResponseBytes } from "./audio";

export const ELEVENLABS_BASE_URL = "https://api.elevenlabs.io";
export const DEFAULT_TIMEOUT_MS = 120_000;

export interface ElevenLabsMeta {
  requestId?: string;
  traceId?: string;
  characterCost?: number;
  currentConcurrentRequests?: number;
  maximumConcurrentRequests?: number;
}

export interface ElevenLabsBinaryResult {
  bytes: Buffer;
  contentType: string | null;
  meta: ElevenLabsMeta;
}

export interface ElevenLabsJsonResult {
  body: any;
  meta: ElevenLabsMeta;
}

function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

export function extractMeta(headers: Headers | Record<string, string>): ElevenLabsMeta {
  const h =
    headers instanceof Headers
      ? headersToObject(headers)
      : Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

  const characterCostRaw = h["character-cost"] ?? h["x-character-cost"];
  const currentRaw = h["current-concurrent-requests"];
  const maxRaw = h["maximum-concurrent-requests"];

  return {
    requestId: h["request-id"] || h["x-request-id"],
    traceId: h["x-trace-id"] || h["trace-id"],
    characterCost: characterCostRaw != null ? Number(characterCostRaw) : undefined,
    currentConcurrentRequests: currentRaw != null ? Number(currentRaw) : undefined,
    maximumConcurrentRequests: maxRaw != null ? Number(maxRaw) : undefined,
  };
}

function detailToMessage(detail: unknown): string | null {
  if (detail == null) return null;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const parts = detail
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const msg = (item as any).msg || (item as any).message;
          const loc = Array.isArray((item as any).loc) ? (item as any).loc.join(".") : "";
          if (msg && loc) return `${loc}: ${msg}`;
          if (msg) return String(msg);
        }
        return null;
      })
      .filter(Boolean);
    return parts.length ? parts.join("; ") : null;
  }
  if (typeof detail === "object") {
    const msg = (detail as any).message || (detail as any).msg;
    if (msg) return String(msg);
  }
  return null;
}

export function formatElevenLabsError(status: number, bodyText: string): string {
  let detail = bodyText.slice(0, 400);
  try {
    const parsed = JSON.parse(bodyText);
    const fromDetail =
      detailToMessage(parsed?.detail) ||
      parsed?.message ||
      (typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message);
    if (fromDetail) detail = String(fromDetail);
  } catch {
    // keep truncated text
  }
  return `ElevenLabs API error (${status}): ${detail || "Unknown error"}`;
}

function buildSignal(timeoutMs: number, abortSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal;
}

function stringifyConnectorDetail(body: any): string {
  if (typeof body === "string") return body.slice(0, 300);
  const fromDetail = detailToMessage(body?.detail);
  if (fromDetail) return fromDetail.slice(0, 300);
  if (typeof body?.message === "string") return body.message.slice(0, 300);
  if (typeof body?.error === "string") return body.error.slice(0, 300);
  return body?.statusText || "";
}

export const ELEVENLABS_JSON_SPEC: ConnectorSpec = {
  name: "ElevenLabs",
  baseUrl: ELEVENLABS_BASE_URL,
  auth: { type: "header", field: "apiKey", name: "xi-api-key" },
  defaultHeaders: { Accept: "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const detail = stringifyConnectorDetail(res.body);
    return `ElevenLabs API error (${res.status}): ${detail || res.statusText || "Unknown error"}`;
  },
};

export async function elevenLabsJson(
  apiKey: string,
  op: {
    method?: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined | null>;
    body?: any;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  },
): Promise<any> {
  return callConnector(
    ELEVENLABS_JSON_SPEC,
    {
      method: op.method,
      path: op.path,
      query: op.query,
      body: op.body,
      timeoutMs: op.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      abortSignal: op.abortSignal,
    },
    { apiKey },
  );
}

async function elevenLabsRaw(
  apiKey: string,
  op: {
    method: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined | null>;
    body?: RequestInit["body"];
    headers?: Record<string, string>;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  },
): Promise<Response> {
  const url = new URL(`${ELEVENLABS_BASE_URL}${op.path.startsWith("/") ? "" : "/"}${op.path}`);
  for (const [k, v] of Object.entries(op.query ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }

  const headers: Record<string, string> = {
    "xi-api-key": apiKey,
    ...(op.headers || {}),
  };

  return fetch(url.toString(), {
    method: op.method,
    headers,
    body: op.body,
    signal: buildSignal(op.timeoutMs ?? DEFAULT_TIMEOUT_MS, op.abortSignal),
  });
}

export async function elevenLabsBinary(
  apiKey: string,
  op: {
    method?: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined | null>;
    body?: RequestInit["body"];
    headers?: Record<string, string>;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  },
): Promise<ElevenLabsBinaryResult> {
  const response = await elevenLabsRaw(apiKey, {
    method: op.method ?? "POST",
    path: op.path,
    query: op.query,
    body: op.body,
    headers: op.headers,
    timeoutMs: op.timeoutMs,
    abortSignal: op.abortSignal,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(formatElevenLabsError(response.status, text));
  }

  const bytes = await readResponseBytes(response, "Generated audio", MAX_AUDIO_BYTES);
  return {
    bytes,
    contentType: response.headers.get("content-type"),
    meta: extractMeta(response.headers),
  };
}

export async function elevenLabsMultipartJson(
  apiKey: string,
  op: {
    method?: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined | null>;
    form: FormData;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  },
): Promise<ElevenLabsJsonResult> {
  const response = await elevenLabsRaw(apiKey, {
    method: op.method ?? "POST",
    path: op.path,
    query: op.query,
    body: op.form,
    // Let fetch set multipart boundary Content-Type.
    timeoutMs: op.timeoutMs,
    abortSignal: op.abortSignal,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(formatElevenLabsError(response.status, text));
  }

  let body: any = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  return { body, meta: extractMeta(response.headers) };
}

export async function elevenLabsMultipartBinary(
  apiKey: string,
  op: {
    method?: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined | null>;
    form: FormData;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  },
): Promise<ElevenLabsBinaryResult> {
  return elevenLabsBinary(apiKey, {
    method: op.method ?? "POST",
    path: op.path,
    query: op.query,
    body: op.form,
    timeoutMs: op.timeoutMs,
    abortSignal: op.abortSignal,
  });
}

export function providerExtras(meta: ElevenLabsMeta): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  if (meta.requestId) extras.provider_request_id = meta.requestId;
  if (meta.traceId) extras.provider_trace_id = meta.traceId;
  if (meta.characterCost != null && Number.isFinite(meta.characterCost)) {
    extras.character_cost = meta.characterCost;
  }
  if (
    meta.currentConcurrentRequests != null &&
    Number.isFinite(meta.currentConcurrentRequests)
  ) {
    extras.current_concurrent_requests = meta.currentConcurrentRequests;
  }
  if (
    meta.maximumConcurrentRequests != null &&
    Number.isFinite(meta.maximumConcurrentRequests)
  ) {
    extras.maximum_concurrent_requests = meta.maximumConcurrentRequests;
  }
  return extras;
}
