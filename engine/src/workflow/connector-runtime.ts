/**
 * connector-runtime.ts — shared HTTP engine for integration nodes.
 *
 * Each integration DESCRIBES its API (a ConnectorSpec) instead of hand-writing
 * fetch, and inherits for free: SSRF host guard, timeout + abort, retry with
 * backoff + Retry-After (429/5xx), consistent response parsing and error policy.
 * See docs/rfcs/connector-runtime.md.
 *
 * Several integrations build their base URL from a tenant credential (Jira,
 * Supabase, NocoDB, Baserow, WordPress, Odoo, Salesforce…), so the host is
 * tenant input: besides the synchronous name check, the name must RESOLVE only
 * to public addresses, on the first request and on every redirect hop.
 */
import { assertSafeUrlTargetGuarded, isBlockedHost } from "../core/net-guard";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;

export interface ConnectorResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: any;
}

export interface ConnectorFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  followRedirects?: boolean;
  abortSignal?: AbortSignal;
}

// ─── low-level helpers ──────────────────────────────────────────────

function headersToObject(h: Headers): Record<string, string> {
  const o: Record<string, string> = {};
  h.forEach((v, k) => { o[k] = v; });
  return o;
}

function parseRetryAfter(v: string | null): number | null {
  if (!v) return null;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0) * 1000, 60_000);
  const when = Date.parse(v);
  if (!Number.isNaN(when)) return Math.min(Math.max(when - Date.now(), 0), 60_000);
  return null;
}

async function parseBody(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Request aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("Request aborted")); }, { once: true });
  });
}

/** One request: SSRF host guard + timeout + manual redirect re-validation. */
async function fetchOnce(
  url: string,
  o: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number; followRedirects: boolean; abortSignal?: AbortSignal },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), o.timeoutMs);
  const onAbort = () => controller.abort();
  if (o.abortSignal) {
    if (o.abortSignal.aborted) controller.abort();
    else o.abortSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    let currentUrl = url;
    let method = o.method;
    let headers = { ...o.headers };
    let body = o.body;
    for (let hop = 0; ; hop++) {
      const from = new URL(currentUrl);
      if (isBlockedHost(from.hostname)) {
        throw new Error(`Access to internal host '${from.hostname}' is not allowed.`);
      }
      // A public-looking name can still point inside (`10.0.0.5.nip.io`).
      await assertSafeUrlTargetGuarded(from, "connector");
      const res = await fetch(currentUrl, { method, headers, body, redirect: "manual", signal: controller.signal });
      const loc = res.headers.get("location");
      if (!o.followRedirects || !(res.status >= 300 && res.status < 400 && loc)) return res;
      if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects: ${url}`);
      const next = new URL(loc as string, from);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD")) {
        method = "GET";
        body = undefined;
      }
      if (next.origin !== from.origin) {
        headers = { ...headers };
        for (const k of Object.keys(headers)) {
          const lk = k.toLowerCase();
          if (lk === "authorization" || lk === "cookie") delete headers[k];
        }
      }
      currentUrl = next.toString();
    }
  } catch (err: any) {
    if (err?.name === "AbortError") throw new Error(`Request timed out after ${o.timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
    o.abortSignal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Shared HTTP engine. Returns the parsed response; does NOT throw on non-2xx
 * (the connector decides its error policy) — throws only on transport/SSRF/
 * timeout failures. Retries 429/5xx with backoff + Retry-After.
 */
export async function connectorFetch(url: string, options: ConnectorFetchOptions = {}): Promise<ConnectorResponse> {
  const method = options.method ?? "GET";
  const headers = options.headers ?? {};
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const followRedirects = options.followRedirects ?? true;
  const { body, abortSignal } = options;

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (abortSignal?.aborted) throw new Error("Request aborted");
    try {
      const res = await fetchOnce(url, { method, headers, body, timeoutMs, followRedirects, abortSignal });
      if (!res.ok && (res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const wait = parseRetryAfter(res.headers.get("retry-after")) ?? retryDelayMs * (attempt + 1);
        await sleep(wait, abortSignal);
        continue;
      }
      return { ok: res.ok, status: res.status, statusText: res.statusText, headers: headersToObject(res.headers), body: await parseBody(res) };
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message || err);
      if (abortSignal?.aborted || msg.includes("is not allowed") || msg.includes("Too many redirects")) throw err;
      if (attempt < maxRetries) { await sleep(retryDelayMs * (attempt + 1), abortSignal); continue; }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("connectorFetch failed");
}

// ─── declarative connector layer ────────────────────────────────────

export type AuthScheme =
  | { type: "none" }
  | { type: "bearer"; field: string }
  | { type: "header"; field: string; name: string; prefix?: string }
  | { type: "basic"; field: string }
  | { type: "query"; field: string; name: string };

export interface ConnectorSpec {
  name: string;
  baseUrl: string | ((creds: Record<string, any>) => string);
  auth: AuthScheme;
  defaultHeaders?: Record<string, string>;
  /** Return an error message to throw, or null if the response is a success.
   *  Default: fail on non-2xx HTTP status. */
  isError?: (res: ConnectorResponse) => string | null;
  /** Optional response shaping. Default: return the parsed body. */
  mapResponse?: (body: any, res: ConnectorResponse) => any;
}

export interface ConnectorOperation {
  method?: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: any;
  headers?: Record<string, string>;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

function joinUrl(base: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path; // absolute (e.g. pagination next_url)
  return base.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
}

function applyAuth(auth: AuthScheme, creds: Record<string, any>, headers: Record<string, string>, url: URL): void {
  if (auth.type === "none") return;
  const value = creds[auth.field];
  if (value == null || value === "") return;
  switch (auth.type) {
    case "bearer": headers["Authorization"] = `Bearer ${value}`; break;
    case "header": headers[auth.name] = `${auth.prefix ?? ""}${value}`; break;
    case "basic": headers["Authorization"] = `Basic ${value}`; break;
    case "query": url.searchParams.set(auth.name, String(value)); break;
  }
}

function defaultHttpError(name: string, res: ConnectorResponse): string {
  const detail = typeof res.body === "string"
    ? res.body.slice(0, 300)
    : (res.body?.message || res.body?.error || res.body?.detail || res.statusText || "");
  return `${name} API error (HTTP ${res.status})${detail ? `: ${detail}` : ""}`;
}

/**
 * Build a request from a connector spec + operation, run it through the shared
 * engine, apply the spec's error policy and response mapping. Returns the body
 * (or throws with a normalized message).
 */
export async function callConnector(spec: ConnectorSpec, op: ConnectorOperation, creds: Record<string, any> = {}): Promise<any> {
  const base = typeof spec.baseUrl === "function" ? spec.baseUrl(creds) : spec.baseUrl;
  const url = new URL(joinUrl(base, op.path));
  for (const [k, v] of Object.entries(op.query ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }

  const headers: Record<string, string> = { ...(spec.defaultHeaders ?? {}), ...(op.headers ?? {}) };
  applyAuth(spec.auth, creds, headers, url);

  const method = op.method ?? "GET";
  let body: string | undefined;
  if (op.body !== undefined && method !== "GET" && method !== "HEAD") {
    if (typeof op.body === "string") {
      body = op.body;
    } else {
      body = JSON.stringify(op.body);
      if (!("Content-Type" in headers) && !("content-type" in headers)) headers["Content-Type"] = "application/json";
    }
  }

  const res = await connectorFetch(url.toString(), { method, headers, body, timeoutMs: op.timeoutMs, abortSignal: op.abortSignal });

  const errMsg = spec.isError ? spec.isError(res) : (res.ok ? null : defaultHttpError(spec.name, res));
  if (errMsg) throw new Error(errMsg);

  return spec.mapResponse ? spec.mapResponse(res.body, res) : res.body;
}
