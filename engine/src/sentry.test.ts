/**
 * sentry.test.ts — the engine serves user apps whose request URLs carry signed
 * preview tokens (`?pt=`) and whose auth flows carry `code`/`token`/`access_token`.
 * These MUST NOT reach Sentry. The scrubber (`beforeSend` / `beforeSendTransaction`
 * → scrubEventInPlace) must strip secrets from every place they can hide:
 * URLs, query strings, headers, cookies, request bodies, extras, contexts,
 * messages, exception values, breadcrumbs and spans — while leaving benign data.
 */
import { describe, expect, test } from "bun:test";
import { scrubEventInPlace, scrubText, scrubUrl, Sentry } from "./sentry";

// Distinctive sentinels: if any survive scrubbing they'd show up in the event JSON.
const SECRETS = [
  "URLSECRET",
  "QSSECRET",
  "AUTHSECRET",
  "COOKIEHDRSECRET",
  "REFERERSECRET",
  "COOKIEJARSECRET",
  "BODYSECRET",
  "EXTRASECRET",
  "EXTRAURLSECRET",
  "MSGSECRET",
  "EXCSECRET",
  "CRUMBSECRET",
  "CTXSECRET",
  "TXNSECRET",
  "TXNURLSECRET",
  "SPANDESCSECRET",
  "SPANDATASECRET",
];

const REDACTED = "[Filtered]";

function expectNoSecrets(event: Sentry.Event): void {
  const json = JSON.stringify(event);
  for (const secret of SECRETS) {
    expect(json).not.toContain(secret);
  }
}

describe("scrubUrl / scrubText helpers", () => {
  test("scrubUrl redacts query + fragment, keeps path and benign params", () => {
    expect(scrubUrl("https://x.dypai.dev/api/v0/o?pt=SEC&limit=10")).toBe(
      "https://x.dypai.dev/api/v0/o?pt=[Filtered]&limit=10",
    );
    expect(scrubUrl("/cb#access_token=SEC&state=ok")).toBe(
      "/cb#access_token=[Filtered]&state=ok",
    );
    expect(scrubUrl("/api/v0/health")).toBe("/api/v0/health");
  });

  test("scrubText redacts embedded tokens but leaves plain prose", () => {
    expect(scrubText("failed calling /x?pt=SEC&a=1")).toContain("pt=[Filtered]");
    expect(scrubText("failed calling /x?pt=SEC&a=1")).not.toContain("SEC&");
    // Benign: `code` not at a query separator → untouched.
    expect(scrubText("status code=500")).toBe("status code=500");
  });
});

describe("scrubEventInPlace — complete error event", () => {
  test("no secret leaks through url, query, headers, cookies, body, extra, message, exception, breadcrumbs, contexts", () => {
    const event = {
      message: "Failed calling https://acme.dypai.dev/api/v0/x?pt=MSGSECRET&ok=1",
      exception: {
        values: [
          {
            type: "Error",
            value: "boom at https://acme.dypai.dev/cb#access_token=EXCSECRET&state=keep",
          },
        ],
      },
      request: {
        url: "https://acme.dypai.dev/api/v0/orders?pt=URLSECRET&limit=10",
        method: "POST",
        query_string: "pt=QSSECRET&limit=10",
        headers: {
          Authorization: "Bearer AUTHSECRET",
          Cookie: "sid=COOKIEHDRSECRET; theme=dark",
          Referer: "https://acme.dypai.dev/checkout?pt=REFERERSECRET&step=2",
          "User-Agent": "dypai-test/1.0",
        },
        cookies: { sid: "COOKIEJARSECRET", theme: "dark" },
        data: {
          order: { id: 42, note: "please rush" },
          payment: { access_token: "BODYSECRET", currency: "EUR" },
        },
      },
      extra: {
        context: { attempt: 2, credentials: { api_key: "EXTRASECRET", region: "eu" } },
        callbackUrl: "https://acme.dypai.dev/done?token=EXTRAURLSECRET&x=1",
      },
      breadcrumbs: [
        {
          category: "fetch",
          data: { url: "https://acme.dypai.dev/p?pt=CRUMBSECRET&a=1", method: "GET" },
        },
      ],
      contexts: {
        trace: { trace_id: "abc123", span_id: "def456", op: "http.server" },
        extra_ctx: { access_token: "CTXSECRET", locale: "es" },
      },
    } as unknown as Sentry.Event;

    scrubEventInPlace(event);
    expectNoSecrets(event);

    const req = event.request as any;

    // Sensitive headers → wholesale [Filtered], keys preserved.
    expect(req.headers.Authorization).toBe(REDACTED);
    expect(req.headers.Cookie).toBe(REDACTED);
    // Non-sensitive header value scrubbed for embedded tokens (Referer w/ ?pt=).
    expect(req.headers.Referer).toContain("pt=[Filtered]");
    expect(req.headers.Referer).toContain("step=2");
    // Benign header untouched.
    expect(req.headers["User-Agent"]).toBe("dypai-test/1.0");

    // Cookies redacted entirely.
    expect(req.cookies).toBe(REDACTED);

    // URL + query keep path & benign params, drop the token.
    expect(req.url).toContain("/api/v0/orders");
    expect(req.url).toContain("pt=[Filtered]");
    expect(req.url).toContain("limit=10");
    expect(req.query_string).toContain("pt=[Filtered]");
    expect(req.query_string).toContain("limit=10");

    // Nested request body: sensitive key redacted, benign kept.
    expect(req.data.payment.access_token).toBe(REDACTED);
    expect(req.data.payment.currency).toBe("EUR");
    expect(req.data.order.id).toBe(42);
    expect(req.data.order.note).toBe("please rush");

    // Nested extras.
    const extra = event.extra as any;
    expect(extra.context.credentials.api_key).toBe(REDACTED);
    expect(extra.context.credentials.region).toBe("eu");
    expect(extra.context.attempt).toBe(2);
    expect(extra.callbackUrl).toContain("token=[Filtered]");
    expect(extra.callbackUrl).toContain("x=1");

    // Message + exception free text.
    expect(event.message).toContain("pt=[Filtered]");
    expect(event.exception?.values?.[0]?.value).toContain("access_token=[Filtered]");

    // Breadcrumb url.
    expect((event.breadcrumbs as any)[0].data.url).toContain("pt=[Filtered]");
    expect((event.breadcrumbs as any)[0].data.method).toBe("GET");

    // Contexts: trace preserved, nested token redacted.
    const ctx = event.contexts as any;
    expect(ctx.trace.trace_id).toBe("abc123");
    expect(ctx.trace.op).toBe("http.server");
    expect(ctx.extra_ctx.access_token).toBe(REDACTED);
    expect(ctx.extra_ctx.locale).toBe("es");
  });
});

describe("scrubEventInPlace — transaction with spans", () => {
  test("scrubs transaction name, span description, and span data URLs", () => {
    const event = {
      type: "transaction",
      transaction: "/api/v0/orders?pt=TXNSECRET",
      request: { url: "https://acme.dypai.dev/api/v0/orders?pt=TXNURLSECRET&limit=5" },
      spans: [
        {
          span_id: "s1",
          trace_id: "t1",
          op: "http.client",
          description: "GET https://acme.dypai.dev/ext?access_token=SPANDESCSECRET&a=1",
          data: {
            "http.url": "https://acme.dypai.dev/ext?access_token=SPANDATASECRET&a=1",
            "http.method": "GET",
          },
          start_timestamp: 0,
          timestamp: 1,
        },
      ],
    } as unknown as Sentry.Event;

    scrubEventInPlace(event);
    expectNoSecrets(event);

    expect(event.transaction).toContain("pt=[Filtered]");
    const span = (event.spans as any)[0];
    expect(span.description).toContain("access_token=[Filtered]");
    expect(span.description).toContain("a=1");
    expect(span.data["http.url"]).toContain("access_token=[Filtered]");
    expect(span.data["http.method"]).toBe("GET");
  });
});

describe("scrubEventInPlace — plain event unchanged", () => {
  test("no-secret event is left intact", () => {
    const event = {
      message: "status code=500",
      extra: { statusCode: 500, note: "all good", path: "/api/v0/health" },
    } as unknown as Sentry.Event;

    scrubEventInPlace(event);

    expect(event.message).toBe("status code=500");
    const extra = event.extra as any;
    expect(extra.statusCode).toBe(500);
    expect(extra.note).toBe("all good");
    expect(extra.path).toBe("/api/v0/health");
  });

  test("filters raw token fields but preserves ambiguous diagnostic keys", () => {
    const event = {
      extra: {
        token: "raw.jwt.secret",
        code: 500,
        key: "cache-key",
        auth: "anonymous",
        session: "debug-session-label",
        sid: 42,
      },
    } as unknown as Sentry.Event;

    scrubEventInPlace(event);

    expect(event.extra).toEqual({
      token: REDACTED,
      code: 500,
      key: "cache-key",
      auth: "anonymous",
      session: "debug-session-label",
      sid: 42,
    });
  });
});
