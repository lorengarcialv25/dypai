/**
 * sentry.ts — Sentry error tracking for the DYPAI runtime engine.
 *
 * MUST be the first import in src/index.ts so Sentry.init() runs before any
 * other side-effecting module is evaluated.
 *
 * No-op unless SENTRY_DSN is set: local/dev and any deploy without the env var
 * run completely clean (no init, zero network). The DSN is read from the
 * environment only — never hardcoded.
 *
 * Sentry.init() also registers the global `uncaughtException` and
 * `unhandledRejection` handlers (onUncaughtException / onUnhandledRejection
 * default integrations), so every unhandled error and promise rejection is
 * captured without us overriding the engine's own fatal-exit / memory-restart
 * semantics.
 *
 * SECURITY: the engine serves user apps. Request URLs carry signed preview
 * tokens (`?pt=`) and auth flows carry `code`/`token`/`access_token`. Those
 * values must NEVER reach Sentry — `scrubUrl` + the `beforeSend` scrubber below
 * redact them from every event, and capture sites scrub any URL/path they pass.
 */
import * as Sentry from "@sentry/node";

const dsn = process.env.SENTRY_DSN?.trim();

/** True only when a DSN is configured. Capture helpers are no-ops otherwise. */
export const sentryEnabled = Boolean(dsn);

// ─── URL / query-string scrubbing ───────────────────────────────────────────

const REDACTED = "[Filtered]";

/** Query keys whose VALUES must be redacted (matched case-insensitively). */
const SENSITIVE_QUERY_KEYS = new Set([
  "pt",
  "preview_token",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "code",
  "session",
  "sid",
  "api_key",
  "apikey",
  "secret",
  "password",
  "authorization",
  "auth",
  "key",
]);

const SENSITIVE_KEYS_PATTERN = [...SENSITIVE_QUERY_KEYS].join("|");

/**
 * Regex redactor. Redacts `key=value` for sensitive keys whether the key sits
 * at the start of the string, after `?`, `&`, or `#` (query params AND URL
 * fragments). Value runs up to the next `&`/`#` or end. Safe on free text: it
 * only touches `sep+key=value` runs, so ordinary prose is left untouched.
 */
function scrubQueryValues(raw: string): string {
  return raw.replace(
    new RegExp(`(^|[?&#])(${SENSITIVE_KEYS_PATTERN})=[^&#]*`, "gi"),
    (_m, sep: string, key: string) => `${sep}${key}=${REDACTED}`,
  );
}

/**
 * Scrub sensitive `key=value` pairs embedded in FREE TEXT — error messages and
 * exception values (e.g. a workflow-execution error whose message quotes a
 * request URL with `?pt=…`). Uses ONLY the regex redactor; the URL parser would
 * mangle prose.
 */
export function scrubText(raw: string): string {
  return scrubQueryValues(raw);
}

/**
 * Redact the VALUES of sensitive query params from a URL or path, preserving
 * the path and the param keys. Parses with `URL` (absolute URLs and relative
 * paths both work); falls back to a regex when the input is not parseable.
 */
export function scrubUrl(raw: string): string {
  if (!raw) return raw;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    // Synthetic base lets relative paths (e.g. "/api/v0/x?token=y") parse.
    const url = new URL(raw, hasScheme ? undefined : "http://scrub.local");
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        url.searchParams.set(key, REDACTED);
        changed = true;
      }
    }
    // OAuth implicit flows carry tokens in the fragment: "#access_token=…".
    if (url.hash) {
      const scrubbedHash = scrubQueryValues(url.hash);
      if (scrubbedHash !== url.hash) {
        url.hash = scrubbedHash;
        changed = true;
      }
    }
    if (!changed) return raw;
    const rebuilt = hasScheme
      ? url.toString()
      : `${url.pathname}${url.search}${url.hash}`;
    // searchParams serialization percent-encodes the marker — restore it.
    return rebuilt.replaceAll(encodeURIComponent(REDACTED), REDACTED);
  } catch {
    return scrubQueryValues(raw);
  }
}

// ─── Deep object scrubbing (headers, cookies, bodies, contexts, extras) ──────

/**
 * Keys whose VALUE must be redacted WHOLESALE wherever they appear as an object
 * field — auth headers, cookies, and any field that names a credential. A token
 * often sits under such a key as an opaque value that `scrubText` can't detect
 * (no `key=value` shape), so the only safe move is to drop the whole value.
 *
 * Matching is separator-insensitive: `X-Api-Key`, `x_api_key`, and `apiKey` all
 * normalize to `xapikey` / `apikey`.
 */
const SENSITIVE_FIELD_KEYS = new Set(
  [
    // Auth / session headers + cookies
    "authorization",
    "proxy-authorization",
    "cookie",
    "cookies",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-access-token",
    "x-sentry-auth",
    "x-csrf-token",
    // Credential-bearing field names
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "secret",
    "password",
    "passwd",
    "api_key",
    "apikey",
    "pt",
    "preview_token",
  ].map(normalizeKey),
);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

/** True when an object field name denotes a secret whose value must be dropped. */
function isSensitiveKey(key: string): boolean {
  return SENSITIVE_FIELD_KEYS.has(normalizeKey(key));
}

const MAX_SCRUB_DEPTH = 8;

/**
 * Recursively scrub an arbitrary value in place:
 *   - strings            → `scrubText` (redacts embedded `?pt=`/`#token=`/…)
 *   - sensitive-key value → `[Filtered]` wholesale
 *   - arrays / objects   → walked, depth-capped to bound cyclic / huge payloads
 * Numbers/booleans/null pass through. Returns the (possibly new) value so string
 * leaves can be reassigned by the caller.
 */
function scrubDeep(value: unknown, depth = 0): unknown {
  if (value == null) return value;
  if (typeof value === "string") return scrubText(value);
  if (typeof value !== "object" || depth >= MAX_SCRUB_DEPTH) return value;

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = scrubDeep(value[i], depth + 1);
    }
    return value;
  }

  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    obj[key] = isSensitiveKey(key) ? REDACTED : scrubDeep(obj[key], depth + 1);
  }
  return obj;
}

/**
 * Strip secrets from an outgoing event in place. Shared by `beforeSend` (errors)
 * and `beforeSendTransaction` (spans/traces, which also carry request URLs).
 * Never throws — a scrubbing bug must not drop the event.
 *
 * Two passes: (1) URL-parser scrubbing on the known URL-shaped fields (keeps
 * fragments handled precisely); (2) recursive `scrubDeep` over every free-form
 * bag (request incl. headers/cookies/body, extras, contexts, breadcrumbs, spans)
 * so tokens can't escape through a header, cookie, nested body field, or extra.
 */
export function scrubEventInPlace(event: Sentry.Event): void {
  try {
    // ── Pass 1: URL-shaped + free-text fields (parser-based where it helps) ──
    if (typeof event.transaction === "string") {
      event.transaction = scrubUrl(event.transaction);
    }
    if (typeof event.message === "string") {
      event.message = scrubText(event.message);
    }
    for (const exc of event.exception?.values ?? []) {
      if (typeof exc.value === "string") exc.value = scrubText(exc.value);
    }

    const req = event.request as Record<string, unknown> | undefined;
    if (req && typeof req.url === "string") req.url = scrubUrl(req.url);

    for (const crumb of event.breadcrumbs ?? []) {
      const data = crumb.data;
      if (!data) continue;
      for (const field of ["url", "to", "from"] as const) {
        if (typeof data[field] === "string") data[field] = scrubUrl(data[field]);
      }
    }

    for (const span of event.spans ?? []) {
      const s = span as { description?: unknown; data?: Record<string, unknown> };
      if (typeof s.description === "string") s.description = scrubText(s.description);
      const data = s.data;
      if (data) {
        for (const [k, v] of Object.entries(data)) {
          if (typeof v === "string" && (k === "url" || k.endsWith(".url") || k.endsWith("_url"))) {
            data[k] = scrubUrl(v);
          }
        }
      }
    }

    // ── Pass 2: recursive deep scrub over every free-form bag ──
    // request: headers (sensitive keys → [Filtered], others → scrubText),
    // cookies (whole value → [Filtered]), query_string, body (req.data), env.
    if (req) scrubDeep(req);
    if (event.extra) scrubDeep(event.extra);
    if (event.contexts) scrubDeep(event.contexts);
    for (const crumb of event.breadcrumbs ?? []) {
      if (crumb.data) scrubDeep(crumb.data);
    }
    for (const span of event.spans ?? []) {
      const data = (span as { data?: Record<string, unknown> }).data;
      if (data) scrubDeep(data);
    }
  } catch {
    // Scrubbing must never throw and drop an event.
  }
}

// ─── Init ────────────────────────────────────────────────────────────────────

/** tracesSampleRate from env (float), default 0.1. */
function envTracesSampleRate(): number {
  const raw = process.env.SENTRY_TRACES_SAMPLE_RATE;
  if (raw === undefined || raw.trim() === "") return 0.1;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : 0.1;
}

if (sentryEnabled) {
  Sentry.init({
    dsn,
    environment:
      process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? "production",
    release: process.env.SENTRY_RELEASE,
    tracesSampleRate: envTracesSampleRate(),
    sendDefaultPii: false,
    beforeSend: (event) => {
      scrubEventInPlace(event);
      return event;
    },
    beforeSendTransaction: (event) => {
      scrubEventInPlace(event);
      return event;
    },
  });
}

/**
 * Capture an exception with optional tags (project/tenant id, request path, …).
 * Falsy tag values are skipped. No-op when Sentry is disabled.
 */
export function captureException(
  err: unknown,
  tags?: Record<string, string | undefined>,
): void {
  if (!sentryEnabled) return;
  Sentry.withScope((scope) => {
    if (tags) {
      for (const [key, value] of Object.entries(tags)) {
        if (value) scope.setTag(key, value);
      }
    }
    Sentry.captureException(err);
  });
}

export { Sentry };
