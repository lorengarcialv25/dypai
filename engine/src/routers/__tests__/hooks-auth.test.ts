import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import hooks, { createHooksGuard } from "../hooks";

const SECRET = "whsec_dGVzdC1zZWNyZXQtZm9yLWR5cC0zNzk=";
const BODY = JSON.stringify({
  user: { email: "victim@example.test" },
  email_data: { email_action_type: "signup", token_hash: "t", redirect_to: "https://evil.test" },
});

/** Every outbound call the hook could make, recorded so we can prove silence. */
let fetched: string[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  fetched = [];
  globalThis.fetch = (async (input: any) => {
    fetched.push(typeof input === "string" ? input : input?.url ?? String(input));
    return new Response(JSON.stringify({ id: "email_1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

// Restored every time: a global left stubbed is exactly the cross-file
// contamination that already breaks 5 files in this directory.
afterEach(() => {
  globalThis.fetch = realFetch;
});

const sentEmails = () => fetched.filter((u) => u.includes("api.resend.com"));

async function sign(secret: string, id: string, ts: string, body: string): Promise<string> {
  const material = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const bin = atob(material);
  const keyBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) keyBytes[i] = bin.charCodeAt(i);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

const nowTs = () => String(Math.floor(Date.now() / 1000));

function post(app: { request: (p: string, init?: any) => Response | Promise<Response> }, path: string, headers: Record<string, string> = {}, body = BODY) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

// ─── The real router, with the real config. GOTRUE_HOOK_SECRET is genuinely
// unset here, which is the state of every deployment. No mocks needed. ────────
describe("/_hooks with no secret configured (production state today)", () => {
  test("an unauthenticated request is refused and sends no email", async () => {
    const res = await post(hooks, "/send-email");
    expect(res.status).toBe(404);
    // The status proves routing. This proves no mail left the building.
    expect(sentEmails()).toEqual([]);
  });

  test("a well-formed signature cannot bypass an unset secret", async () => {
    const ts = nowTs();
    const res = await post(hooks, "/send-email", {
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": await sign(SECRET, "msg_1", ts, BODY),
    });
    expect(res.status).toBe(404);
    expect(sentEmails()).toEqual([]);
  });

});

// ─── The guard itself, on a throwaway app. No config, so no module mocking. ───
describe("createHooksGuard with a secret configured", () => {
  /** Mirrors the real handler's contract: parses the body and answers 200. */
  const appWith = (secret: string) => {
    const app = new Hono();
    app.use("*", createHooksGuard(() => secret));
    app.post("/send-email", async (c) => {
      const body = await c.req.json();
      return c.json({ ok: true, email: body?.user?.email }, 200);
    });
    // A second live route, so "the guard is wildcarded" can be proven rather than
    // confused with Hono's own 404 for an unregistered path.
    app.post("/some-future-hook", (c) => c.json({ ok: true }, 200));
    return app;
  };

  test("a correctly signed request passes, and the handler can still read the body", async () => {
    const app = appWith(SECRET);
    const ts = nowTs();
    const res = await post(app, "/send-email", {
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": await sign(SECRET, "msg_1", ts, BODY),
    });
    expect(res.status).toBe(200);
    // Proves reading the raw body for verification did not consume it.
    expect(await res.json()).toEqual({ ok: true, email: "victim@example.test" });
  });

  test("a wrong signature is refused", async () => {
    const app = appWith(SECRET);
    const ts = nowTs();
    const res = await post(app, "/send-email", {
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    });
    expect(res.status).toBe(404);
  });

  test("a valid but stale signature is refused (replay)", async () => {
    const app = appWith(SECRET);
    const stale = String(Math.floor(Date.now() / 1000) - 301);
    const res = await post(app, "/send-email", {
      "webhook-id": "msg_1",
      "webhook-timestamp": stale,
      "webhook-signature": await sign(SECRET, "msg_1", stale, BODY),
    });
    expect(res.status).toBe(404);
  });

  test("a request with no signature headers is refused", async () => {
    const app = appWith(SECRET);
    const res = await post(app, "/send-email");
    expect(res.status).toBe(404);
  });

  // Both halves matter: the 404 alone would also be produced by an unregistered
  // path, and the 200 alone would not show the guard runs. Together they prove
  // the guard is wildcarded across the router rather than bound to /send-email.
  test("a second route on the router is guarded too, not just send-email", async () => {
    const app = appWith(SECRET);
    const unsigned = await post(app, "/some-future-hook");
    expect(unsigned.status).toBe(404);

    const ts = nowTs();
    const signed = await post(app, "/some-future-hook", {
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": await sign(SECRET, "msg_1", ts, BODY),
    });
    expect(signed.status).toBe(200);
  });
});
