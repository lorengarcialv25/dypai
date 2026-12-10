import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";
import { assertSafeUrlTarget } from "../javascript-code/helpers";
import { requestConfigStorage } from "../../../core/db";
import { yieldWorkWhile } from "../../../core/work-slot";

/**
 * An external wait may not outlive the operation that contains it: the node's
 * timeout is capped by the size's workflow budget (and the absolute 120s cap).
 * Until sizes carry an explicit per-node wall column (capacity Fase 3), a node
 * could wait 120s while a Nano workflow dies at 60s — capacity Fase 1.
 */
export function resolveHttpTimeoutMs(
  requestedMs: unknown,
  planWorkflowSeconds: number | undefined,
): number {
  // Floor at 60s: the orchestrator's WORKFLOW_MIN_TIMEOUT_SECONDS floor means
  // every workflow effectively gets >=60s today, so a call that fits under 60s
  // must keep working even on legacy rows with tiny timeouts (lite=20s).
  const planCapMs =
    typeof planWorkflowSeconds === "number" && planWorkflowSeconds > 0
      ? Math.max(planWorkflowSeconds * 1000, 60_000)
      : 120_000;
  const requested = Number(requestedMs) || 30_000;
  return Math.min(Math.max(requested, 1_000), Math.min(120_000, planCapMs));
}

// ─── Credentials ──────────────────────────────────────────────────

export const HttpRequestCredentials = defineCredentials({
  name: "http_request",
  display_name: "HTTP Request Credentials",
  description: "Generic credentials for HTTP requests (API key, token, etc.).",
  // Mismo criterio que HttpRequestNode (no hay asset http.png en static)
  icon: "lucide:globe",
  schema_json: {
    properties: [
      {
        name: "token",
        displayName: "Token / API Key",
        type: "string",
        required: true,
        description: "The authentication token, API key, or secret.",
        placeholder: "your-api-key-or-token",
      },
      {
        name: "header_name",
        displayName: "Header Name",
        type: "string",
        required: false,
        description: "Custom header name. If empty, uses Authorization: Bearer <token>.",
        placeholder: "X-API-Key",
      },
    ],
  },
});

// ─── Helpers ──────────────────────────────────────────────────────

/** Reject body settings that would otherwise be silently discarded. */
function validateBodyConfiguration(params: Record<string, any>): NodeValidationIssue[] {
  const issues: NodeValidationIssue[] = [];
  if (params.body !== undefined && params.body !== null) {
    issues.push({
      error: "invalid_parameter",
      detail: "'body' is not supported by http_request. For JSON use body_type='json' and body_json; for raw content use body_type='raw' and body_raw.",
    });
  }

  const json = params.body_json;
  // Empty hidden controls may remain after switching body type in the editor.
  // Only reject a populated payload when no body serializer is selected.
  const hasJsonPayload = json !== undefined && json !== null && json !== ""
    && (typeof json !== "object" || Object.keys(json).length > 0);
  if (hasJsonPayload && (!params.body_type || params.body_type === "none")) {
    issues.push({
      error: "invalid_parameter",
      detail: "'body_json' would be ignored without body_type='json'. Set body_type='json' to send this payload, or remove body_json for a request without a body.",
    });
  }
  return issues;
}

/** Resolve a dot-path like "data.items" on an object */
function resolvePath(obj: any, path: string): any {
  if (!path) return obj;
  const parts = path.split(".");
  let current = obj;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

/** Parse response based on content-type or forced type */
async function parseResponse(response: Response, responseType: string): Promise<any> {
  const contentType = response.headers.get("content-type") || "";

  switch (responseType) {
    case "json":
      try {
        return (await response.json()) as any;
      } catch {
        return await response.text();
      }
    case "text":
      return await response.text();
    case "binary": {
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return { base64: btoa(binary), content_type: contentType, size: bytes.length };
    }
    case "auto":
    default:
      if (contentType.includes("application/json")) {
        try {
          return (await response.json()) as any;
        } catch {
          return await response.text();
        }
      }
      return await response.text();
  }
}

/** Build full output with optional headers/status */
function buildOutput(response: Response, body: any, fullResponse: boolean): any {
  if (!fullResponse) return body;

  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });

  return {
    status_code: response.status,
    status_text: response.statusText,
    ok: response.ok,
    headers,
    body,
  };
}

// ─── Node Definition ──────────────────────────────────────────────

export const HttpRequestNode = defineNode({
  type: "http_request",
  displayName: "HTTP Request",
  description: "Make HTTP requests to any external API.",
  icon: "lucide:globe",
  version: "0.0.1",
  category: "Core",

  credentials: { type: "http_request", required: false },

  parameters: [
    // ── Core ──
    {
      name: "method",
      displayName: "Method",
      type: "options",
      required: true,
      default: "GET",
      options: [
        { name: "GET", value: "GET" },
        { name: "POST", value: "POST" },
        { name: "PUT", value: "PUT" },
        { name: "PATCH", value: "PATCH" },
        { name: "DELETE", value: "DELETE" },
        { name: "HEAD", value: "HEAD" },
        { name: "OPTIONS", value: "OPTIONS" },
      ],
      visibility: "both",
    },
    {
      name: "url",
      displayName: "URL",
      type: "string",
      required: true,
      placeholder: "https://api.example.com/v1/resource",
      description: "The URL to send the request to.",
      visibility: "both",
    },

    // ── Authentication ──
    {
      name: "auth_type",
      displayName: "Authentication",
      type: "options",
      default: "none",
      options: [
        { name: "None", value: "none" },
        { name: "Credential (stored)", value: "credential" },
        { name: "Bearer Token", value: "bearer" },
        { name: "Basic Auth", value: "basic" },
        { name: "Header Auth", value: "header_auth" },
        { name: "Query Auth", value: "query_auth" },
      ],
      visibility: "both",
    },
    {
      name: "credential_id",
      displayName: "Credential",
      type: "credentialsSelect",
      credentialType: "http_request",
      displayOptions: { show: { auth_type: ["credential"] } },
      visibility: "user",
    },
    {
      name: "auth_bearer_token",
      displayName: "Bearer Token",
      type: "string",
      placeholder: "your-bearer-token",
      displayOptions: { show: { auth_type: ["bearer"] } },
      visibility: "both",
    },
    {
      name: "auth_basic_username",
      displayName: "Username",
      type: "string",
      displayOptions: { show: { auth_type: ["basic"] } },
      visibility: "both",
    },
    {
      name: "auth_basic_password",
      displayName: "Password",
      type: "string",
      displayOptions: { show: { auth_type: ["basic"] } },
      visibility: "both",
    },
    {
      name: "auth_header_name",
      displayName: "Header Name",
      type: "string",
      placeholder: "X-API-Key",
      displayOptions: { show: { auth_type: ["header_auth"] } },
      visibility: "both",
    },
    {
      name: "auth_header_value",
      displayName: "Header Value",
      type: "string",
      displayOptions: { show: { auth_type: ["header_auth"] } },
      visibility: "both",
    },
    {
      name: "auth_query_name",
      displayName: "Query Parameter Name",
      type: "string",
      placeholder: "api_key",
      displayOptions: { show: { auth_type: ["query_auth"] } },
      visibility: "both",
    },
    {
      name: "auth_query_value",
      displayName: "Query Parameter Value",
      type: "string",
      displayOptions: { show: { auth_type: ["query_auth"] } },
      visibility: "both",
    },

    // ── Headers & Query Params ──
    {
      name: "headers",
      displayName: "Headers",
      type: "json",
      default: {},
      description: "Custom headers as key-value JSON object.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "idempotency_key",
      displayName: "Idempotency Key",
      type: "string",
      required: false,
      description: "Optional `Idempotency-Key` header for safe retries on mutating requests. Only applied to POST/PUT/PATCH/DELETE.",
      visibility: "both",
    },
    {
      name: "query_params",
      displayName: "Query Parameters",
      type: "json",
      default: {},
      description: "Query parameters as key-value JSON object.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },

    // ── Body ──
    {
      name: "body_type",
      displayName: "Body Type",
      type: "options",
      default: "none",
      options: [
        { name: "None", value: "none" },
        { name: "JSON", value: "json" },
        { name: "Form URL-Encoded", value: "form_urlencoded" },
        { name: "Form-Data (Multipart)", value: "form_data" },
        { name: "Raw", value: "raw" },
      ],
      displayOptions: { show: { method: ["POST", "PUT", "PATCH", "DELETE"] } },
      visibility: "both",
    },
    {
      name: "body_json",
      displayName: "Body (JSON)",
      type: "json",
      description: "JSON object to send as request body.",
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { body_type: ["json"] } },
      visibility: "both",
    },
    {
      name: "body_form",
      displayName: "Body (Form Fields)",
      type: "json",
      description: "Key-value pairs for form data.",
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { body_type: ["form_urlencoded", "form_data"] } },
      visibility: "both",
    },
    {
      name: "body_raw",
      displayName: "Body (Raw)",
      type: "string",
      description: "Raw body content (XML, text, etc.).",
      typeOptions: { widget: "code_editor", rows: 10 },
      displayOptions: { show: { body_type: ["raw"] } },
      visibility: "both",
    },
    {
      name: "body_content_type",
      displayName: "Content-Type",
      type: "string",
      default: "text/plain",
      placeholder: "application/xml",
      displayOptions: { show: { body_type: ["raw"] } },
      visibility: "both",
    },

    // ── Response ──
    {
      name: "response_type",
      displayName: "Response Format",
      type: "options",
      default: "auto",
      options: [
        { name: "Auto-detect", value: "auto" },
        { name: "JSON", value: "json" },
        { name: "Text", value: "text" },
        { name: "Binary", value: "binary" },
      ],
      visibility: "both",
    },
    {
      name: "full_response",
      displayName: "Return Full Response",
      type: "boolean",
      default: false,
      description: "Include status code, headers, and status text in output.",
      visibility: "both",
    },

    // ── Options ──
    {
      name: "timeout_ms",
      displayName: "Timeout (ms)",
      type: "number",
      default: 30000,
      description: "Request timeout in milliseconds.",
      visibility: "both",
    },
    {
      name: "follow_redirects",
      displayName: "Follow Redirects",
      type: "boolean",
      default: true,
      visibility: "both",
    },
    {
      name: "ignore_ssl_errors",
      displayName: "Ignore SSL Errors",
      type: "boolean",
      default: false,
      description: "Skip SSL certificate validation.",
      visibility: "both",
    },
    {
      name: "never_error",
      displayName: "Never Error",
      type: "boolean",
      default: false,
      description: "Don't throw on non-2xx status codes. Return the error response as data.",
      visibility: "both",
    },
    {
      name: "retries",
      displayName: "Retries",
      type: "number",
      default: 0,
      description: "Number of retry attempts (0-5). Only retries on 5xx/429/network errors.",
      visibility: "both",
    },
    {
      name: "retry_delay_ms",
      displayName: "Retry Delay (ms)",
      type: "number",
      default: 1000,
      description: "Base delay between retries (linear backoff).",
      visibility: "both",
    },

    // ── Pagination ──
    {
      name: "pagination_mode",
      displayName: "Pagination",
      type: "options",
      default: "off",
      options: [
        { name: "Off", value: "off" },
        { name: "Next URL in Response", value: "next_url", description: "Follow a URL from the response for the next page." },
        { name: "Page/Offset Parameter", value: "offset", description: "Increment a query parameter for each page." },
      ],
      visibility: "both",
    },
    {
      name: "pagination_next_url_path",
      displayName: "Next URL Path",
      type: "string",
      placeholder: "pagination.next_url",
      description: "Dot-path to the next page URL in the response JSON.",
      displayOptions: { show: { pagination_mode: ["next_url"] } },
      visibility: "both",
    },
    {
      name: "pagination_param_name",
      displayName: "Page/Offset Parameter",
      type: "string",
      placeholder: "page",
      description: "Query parameter name for the page number or offset.",
      displayOptions: { show: { pagination_mode: ["offset"] } },
      visibility: "both",
    },
    {
      name: "pagination_param_start",
      displayName: "Start Value",
      type: "number",
      default: 1,
      displayOptions: { show: { pagination_mode: ["offset"] } },
      visibility: "both",
    },
    {
      name: "pagination_param_increment",
      displayName: "Increment By",
      type: "number",
      default: 1,
      displayOptions: { show: { pagination_mode: ["offset"] } },
      visibility: "both",
    },
    {
      name: "pagination_max_pages",
      displayName: "Max Pages",
      type: "number",
      default: 10,
      description: "Maximum number of pages to fetch (hard cap: 100).",
      displayOptions: { show: { pagination_mode: ["next_url", "offset"] } },
      visibility: "both",
    },
    {
      name: "pagination_data_path",
      displayName: "Data Path",
      type: "string",
      placeholder: "data",
      description: "Dot-path to the array of items in the response (e.g. 'data', 'results').",
      displayOptions: { show: { pagination_mode: ["next_url", "offset"] } },
      visibility: "both",
    },
  ],

  // ─── Validation ─────────────────────────────────────────────────

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = validateBodyConfiguration(params);
    const { auth_type, body_type, method, pagination_mode } = params;

    // ── auth: bearer requiere token ───────────────────────────────────────────
    if (auth_type === "bearer") {
      const token = params.auth_bearer_token;
      const hasPlaceholder = typeof token === "string" && token.includes("${");
      if (!token && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'Bearer Token' es obligatorio cuando auth_type=bearer.",
        });
      }
    }

    // ── auth: basic requiere username Y password ──────────────────────────────
    if (auth_type === "basic") {
      const user = params.auth_basic_username;
      const pass = params.auth_basic_password;
      const userHasPlaceholder = typeof user === "string" && user.includes("${");
      const passHasPlaceholder = typeof pass === "string" && pass.includes("${");
      if (!user && !userHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Username' es obligatorio cuando auth_type=basic." });
      }
      if (!pass && !passHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Password' es obligatorio cuando auth_type=basic." });
      }
    }

    // ── auth: header_auth requiere nombre Y valor ─────────────────────────────
    if (auth_type === "header_auth") {
      const name = params.auth_header_name;
      const value = params.auth_header_value;
      const nameHasPlaceholder = typeof name === "string" && name.includes("${");
      const valueHasPlaceholder = typeof value === "string" && value.includes("${");
      if (!name && !nameHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Header Name' es obligatorio cuando auth_type=header_auth." });
      }
      if (!value && !valueHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Header Value' es obligatorio cuando auth_type=header_auth." });
      }
    }

    // ── auth: query_auth requiere nombre Y valor ──────────────────────────────
    if (auth_type === "query_auth") {
      const name = params.auth_query_name;
      const value = params.auth_query_value;
      const nameHasPlaceholder = typeof name === "string" && name.includes("${");
      const valueHasPlaceholder = typeof value === "string" && value.includes("${");
      if (!name && !nameHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Query Parameter Name' es obligatorio cuando auth_type=query_auth." });
      }
      if (!value && !valueHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Query Parameter Value' es obligatorio cuando auth_type=query_auth." });
      }
    }

    // ── body_type=json en métodos que no admiten body ─────────────────────────
    const bodyMethods = ["POST", "PUT", "PATCH", "DELETE"];
    if (body_type && body_type !== "none" && method && !bodyMethods.includes(method)) {
      issues.push({
        error: "invalid_parameter",
        detail: `'body_type=${body_type}' no tiene efecto con method=${method}. El body solo aplica a POST, PUT, PATCH y DELETE.`,
      });
    }

    // ── pagination: next_url requiere path ────────────────────────────────────
    if (pagination_mode === "next_url") {
      const path = params.pagination_next_url_path;
      const hasPlaceholder = typeof path === "string" && path.includes("${");
      if (!path && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'Next URL Path' es obligatorio cuando pagination_mode=next_url. Ej: pagination.next_url",
        });
      }
    }

    // ── pagination: offset requiere nombre del parámetro ─────────────────────
    if (pagination_mode === "offset") {
      const paramName = params.pagination_param_name;
      const hasPlaceholder = typeof paramName === "string" && paramName.includes("${");
      if (!paramName && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'Page/Offset Parameter' es obligatorio cuando pagination_mode=offset. Ej: page",
        });
      }
    }

    return issues;
  },

  // ─── Execution ──────────────────────────────────────────────────

  run: async (ctx: NodeExecutionContext) => {
    const input = ctx.input;
    const method: string = input.method || "GET";
    const url: string = input.url;

    if (!url) throw new Error("URL is required.");
    const bodyIssues = validateBodyConfiguration(input);
    if (bodyIssues.length) {
      throw new Error(`HTTP_BODY_CONFIGURATION_INVALID: ${bodyIssues.map((issue) => issue.detail).join(" ")}`);
    }

    // Normalize URL
    const normalizedUrl = url.startsWith("http://") || url.startsWith("https://")
      ? url
      : `https://${url}`;

    // ── Build headers ──

    const finalHeaders: Record<string, string> = {};

    // Custom headers
    const customHeaders = input.headers;
    if (customHeaders && typeof customHeaders === "object" && !Array.isArray(customHeaders)) {
      for (const [key, value] of Object.entries(customHeaders)) {
        if (key) finalHeaders[key] = String(value);
      }
    }

    // ── Apply authentication ──

    const authType: string = input.auth_type || "none";

    switch (authType) {
      case "credential": {
        const token = ctx.credentials?.token || ctx.credentials?.apiKey;
        if (token) {
          const headerName = ctx.credentials?.header_name;
          if (headerName) {
            finalHeaders[headerName] = token;
          } else {
            finalHeaders["Authorization"] = `Bearer ${token}`;
          }
        }
        break;
      }
      case "bearer":
        if (input.auth_bearer_token) {
          finalHeaders["Authorization"] = `Bearer ${input.auth_bearer_token}`;
        }
        break;
      case "basic": {
        const encoded = btoa(`${input.auth_basic_username || ""}:${input.auth_basic_password || ""}`);
        finalHeaders["Authorization"] = `Basic ${encoded}`;
        break;
      }
      case "header_auth":
        if (input.auth_header_name && input.auth_header_value) {
          finalHeaders[input.auth_header_name] = input.auth_header_value;
        }
        break;
      case "query_auth":
        // Handled in query params below
        break;
    }

    const normalizedMethod = method.toUpperCase();
    if (
      typeof input.idempotency_key === "string"
      && input.idempotency_key.trim().length > 0
      && ["POST", "PUT", "PATCH", "DELETE"].includes(normalizedMethod)
      && !("Idempotency-Key" in finalHeaders)
    ) {
      finalHeaders["Idempotency-Key"] = input.idempotency_key.trim();
    }

    // ── Build query parameters ──

    const queryParams = new URLSearchParams();
    const customQuery = input.query_params;
    if (customQuery && typeof customQuery === "object" && !Array.isArray(customQuery)) {
      for (const [key, value] of Object.entries(customQuery)) {
        if (key && value != null) queryParams.set(key, String(value));
      }
    }
    if (authType === "query_auth" && input.auth_query_name && input.auth_query_value) {
      queryParams.set(input.auth_query_name, input.auth_query_value);
    }

    // ── Build body ──

    const bodyType: string = input.body_type || "none";
    let requestBody: any = undefined;
    const bodyMethods = ["POST", "PUT", "PATCH", "DELETE"];

    if (bodyMethods.includes(method) && bodyType !== "none") {
      switch (bodyType) {
        case "json":
          finalHeaders["Content-Type"] = finalHeaders["Content-Type"] || "application/json";
          requestBody = typeof input.body_json === "string"
            ? input.body_json
            : JSON.stringify(input.body_json || {});
          break;

        case "form_urlencoded": {
          finalHeaders["Content-Type"] = finalHeaders["Content-Type"] || "application/x-www-form-urlencoded";
          const form = new URLSearchParams();
          const formData = input.body_form;
          if (formData && typeof formData === "object") {
            for (const [key, value] of Object.entries(formData)) {
              form.set(key, String(value));
            }
          }
          requestBody = form.toString();
          break;
        }

        case "form_data": {
          const formData = new FormData();
          const fields = input.body_form;
          if (fields && typeof fields === "object") {
            for (const [key, value] of Object.entries(fields)) {
              formData.append(key, String(value));
            }
          }
          requestBody = formData;
          // Don't set Content-Type — fetch adds multipart/form-data with boundary
          break;
        }

        case "raw":
          finalHeaders["Content-Type"] = finalHeaders["Content-Type"] || input.body_content_type || "text/plain";
          requestBody = input.body_raw || "";
          break;
      }
    }

    // ── Fetch options ──

    const timeoutMs = resolveHttpTimeoutMs(
      input.timeout_ms,
      requestConfigStorage.getStore()?.workflow_timeout_seconds,
    );
    const followRedirects = input.follow_redirects !== false;
    const neverError = input.never_error === true;
    const maxRetries = Math.min(Math.max(input.retries || 0, 0), 5);
    const retryDelay = input.retry_delay_ms || 1000;
    const responseType: string = input.response_type || "auto";
    const fullResponse = input.full_response === true;

    const getAbortError = (): Error => {
      if (ctx.abortSignal?.reason instanceof Error) return ctx.abortSignal.reason;
      return new Error("Workflow execution was aborted.");
    };

    const throwIfAborted = (): void => {
      if (ctx.abortSignal?.aborted) {
        throw getAbortError();
      }
    };

    const sleepWithAbort = async (ms: number): Promise<void> => {
      if (ms <= 0) return;
      const signal = ctx.abortSignal;
      if (!signal) {
        await Bun.sleep(ms);
        return;
      }

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);

        const onAbort = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          reject(getAbortError());
        };

        if (signal.aborted) {
          onAbort();
          return;
        }

        signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    // ── Build URL with query params ──

    const buildUrl = (baseUrl: string, extraParams?: URLSearchParams): string => {
      const merged = new URLSearchParams(queryParams);
      if (extraParams) {
        extraParams.forEach((value, key) => merged.set(key, value));
      }
      const qs = merged.toString();
      if (!qs) return baseUrl;
      return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${qs}`;
    };

    // ── Execute single request ──

    const MAX_REDIRECTS = 20;

    const executeRequest = async (targetUrl: string): Promise<Response> => {
      throwIfAborted();
      const controller = new AbortController();
      const cleanupAbortBinding = (() => {
        if (!ctx.abortSignal) return () => {};
        const onAbort = () => controller.abort(getAbortError());
        if (ctx.abortSignal.aborted) {
          onAbort();
          return () => {};
        }
        ctx.abortSignal.addEventListener("abort", onAbort, { once: true });
        return () => ctx.abortSignal?.removeEventListener("abort", onAbort);
      })();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        let currentUrl = targetUrl;
        let currentMethod = method;
        let currentBody = requestBody;
        let currentHeaders: Record<string, string> = { ...(finalHeaders as Record<string, string>) };

        // Redirects are followed MANUALLY so the SSRF guard re-validates every
        // hop — a public URL must never be able to redirect into the internal
        // network. When follow_redirects is off, a 3xx is returned as-is (legacy).
        for (let hop = 0; ; hop++) {
          // SSRF guard: block internal/private/link-local/metadata targets
          // (with DNS resolution to defeat rebinding) before connecting.
          await assertSafeUrlTarget(new URL(currentUrl));

          const opts: RequestInit = {
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody,
            redirect: "manual",
            signal: controller.signal,
          };
          // Bun: ignore SSL via tls option
          if (input.ignore_ssl_errors) {
            (opts as any).tls = { rejectUnauthorized: false };
          }

          // Esperar a un tercero no es trabajar (capacidad Fase 2).
          const response = await yieldWorkWhile(() => fetch(currentUrl, opts));

          const location = response.headers.get("location");
          const isRedirect = response.status >= 300 && response.status < 400 && !!location;
          if (!followRedirects || !isRedirect) {
            return response;
          }
          if (hop >= MAX_REDIRECTS) {
            throw new Error(`Too many redirects (>${MAX_REDIRECTS}): ${method} ${targetUrl}`);
          }

          const fromUrl = new URL(currentUrl);
          const nextUrl = new URL(location as string, fromUrl);
          // Match fetch "follow" semantics: 303 (and a non-GET on 301/302) → GET.
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) &&
              currentMethod !== "GET" &&
              currentMethod !== "HEAD")
          ) {
            currentMethod = "GET";
            currentBody = undefined;
          }
          // Drop credentials when redirecting cross-origin, like fetch does.
          if (nextUrl.origin !== fromUrl.origin) {
            currentHeaders = { ...currentHeaders };
            for (const k of Object.keys(currentHeaders)) {
              const lk = k.toLowerCase();
              if (lk === "authorization" || lk === "cookie") delete currentHeaders[k];
            }
          }
          currentUrl = nextUrl.toString();
        }
      } catch (error: any) {
        if (ctx.abortSignal?.aborted) {
          throw getAbortError();
        }
        if (error.name === "AbortError") {
          throw new Error(`Request timed out after ${timeoutMs}ms: ${method} ${targetUrl}`);
        }
        // Surface SSRF / redirect-limit errors verbatim instead of as "Network error".
        if (
          error instanceof Error &&
          (error.message.includes("is not allowed") ||
            error.message.includes("Could not safely resolve") ||
            error.message.includes("Too many redirects"))
        ) {
          throw error;
        }
        throw new Error(`Network error: ${error.message} — ${method} ${targetUrl}`);
      } finally {
        clearTimeout(timer);
        cleanupAbortBinding();
      }
    };

    // ── Execute with retry ──

    const executeWithRetry = async (targetUrl: string): Promise<Response> => {
      let lastError: Error | null = null;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        throwIfAborted();
        try {
          const response = await executeRequest(targetUrl);

          // Retry on 5xx/429 if we have retries left
          if (!response.ok && attempt < maxRetries && (response.status >= 500 || response.status === 429)) {
            lastError = new Error(`HTTP ${response.status}: ${response.statusText}`);
            await sleepWithAbort(retryDelay * (attempt + 1));
            continue;
          }

          return response;
        } catch (error: any) {
          lastError = error;
          if (attempt < maxRetries) {
            await sleepWithAbort(retryDelay * (attempt + 1));
            continue;
          }
          throw error;
        }
      }

      throw lastError;
    };

    // ── Handle error response ──

    const handleErrorResponse = async (response: Response): Promise<never> => {
      const errorBody = await response.text().catch(() => "");
      throw new Error(
        `HTTP ${response.status} ${response.statusText}: ${errorBody.slice(0, 500)}`
      );
    };

    // ── Pagination ──

    const paginationMode: string = input.pagination_mode || "off";

    if (paginationMode !== "off") {
      const maxPages = Math.min(input.pagination_max_pages || 10, 100);
      const dataPath: string = input.pagination_data_path || "";
      const allItems: any[] = [];
      let currentUrl = normalizedUrl;
      let pageCount = 0;
      let currentOffset = input.pagination_param_start ?? 1;

      while (pageCount < maxPages) {
        // Build request URL for this page
        let requestUrl: string;
        if (paginationMode === "offset" && input.pagination_param_name) {
          const pageParams = new URLSearchParams();
          pageParams.set(input.pagination_param_name, String(currentOffset));
          requestUrl = buildUrl(currentUrl, pageParams);
        } else {
          requestUrl = buildUrl(currentUrl);
        }

        const response = await executeWithRetry(requestUrl);

        if (!response.ok && !neverError) {
          await handleErrorResponse(response);
        }

        const body = await parseResponse(response, responseType);

        // Extract items from response
        const pageItems = dataPath ? resolvePath(body, dataPath) : body;

        if (Array.isArray(pageItems)) {
          allItems.push(...pageItems);
        } else if (pageItems != null) {
          allItems.push(pageItems);
        }

        pageCount++;

        // Determine next page
        if (paginationMode === "next_url" && input.pagination_next_url_path) {
          const nextUrl = resolvePath(body, input.pagination_next_url_path);
          if (!nextUrl || typeof nextUrl !== "string") break;
          currentUrl = nextUrl;
        } else if (paginationMode === "offset") {
          if (!Array.isArray(pageItems) || pageItems.length === 0) break;
          currentOffset += input.pagination_param_increment || 1;
        } else {
          break;
        }
      }

      return fullResponse
        ? { items: allItems, total_items: allItems.length, pages_fetched: pageCount }
        : allItems;
    }

    // ── Single request (no pagination) ──

    const response = await executeWithRetry(buildUrl(normalizedUrl));

    if (!response.ok && !neverError) {
      await handleErrorResponse(response);
    }

    const body = await parseResponse(response, responseType);
    return buildOutput(response, body, fullResponse);
  },
});
