/**
 * Every credential-referencing webhook verify mode resolves its secret from
 * system.credentials (by id or name). The flow compiler and YAML endpoints only
 * carry a credential NAME; before this, hmac/header_token/basic_auth/polar
 * rejected every delivery with 401 (Meta/Instagram, 2026-11-13).
 */
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { validateWebhookAuth } from "../webhooks";
import {
  credentialSecretValue,
  resolveWebhookCredentialSecret,
  standardWebhookKeyCandidates,
  verifyStandardWebhook,
} from "../webhook-auth-secrets";

type Row = { id: string; name: string; type: string; data_encrypted: unknown };

/** Fake tagged-template sql over credential rows (newest first = array order). */
function fakeDb(rows: Row[]) {
  return async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join("?");
    let out = rows;
    if (text.includes("stripe_webhook")) out = out.filter((r) => r.type === "stripe_webhook");
    if (text.includes("WHERE id =")) return out.filter((r) => r.id === values[0]);
    if (text.includes("WHERE name =")) return out.filter((r) => r.name === values[0]).slice(0, 1);
    return [];
  };
}
const empty = fakeDb([]);
const custom = (name: string, value: unknown): Row => ({ id: `id-${name}`, name, type: "custom", data_encrypted: value });

const BODY = '{"object":"instagram","entry":[{"id":"1","messaging":[]}]}';
const hubSig = (secret: string, body = BODY) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

describe("credentialSecretValue", () => {
  test("plain string and common object shapes", () => {
    expect(credentialSecretValue("x")).toBe("x");
    expect(credentialSecretValue({ value: "v" })).toBe("v");
    expect(credentialSecretValue({ signingSecret: "s" })).toBe("s");
    expect(credentialSecretValue({ secret: "t" })).toBe("t");
    expect(credentialSecretValue({ password: "p" })).toBe("p");
    expect(credentialSecretValue("")).toBeUndefined();
    expect(credentialSecretValue({ other: 1 })).toBeUndefined();
    expect(credentialSecretValue(null)).toBeUndefined();
  });
});

describe("resolveWebhookCredentialSecret", () => {
  test("by name, any type", async () => {
    expect(await resolveWebhookCredentialSecret({ credential_name: "A" }, fakeDb([custom("A", "s")]))).toBe("s");
  });
  test("id wins over name", async () => {
    const db = fakeDb([custom("A", "by-id"), custom("B", "by-name")]);
    expect(await resolveWebhookCredentialSecret({ credential_id: "id-A", credential_name: "B" }, db)).toBe("by-id");
  });
  test("missing or failing lookups resolve to undefined", async () => {
    expect(await resolveWebhookCredentialSecret({ credential_name: "NOPE" }, empty)).toBeUndefined();
    const broken = (async () => { throw new Error("boom"); }) as any;
    expect(await resolveWebhookCredentialSecret({ credential_name: "X" }, broken)).toBeUndefined();
    expect(await resolveWebhookCredentialSecret({}, empty)).toBeUndefined();
  });
});

describe("hmac (Meta X-Hub-Signature-256)", () => {
  const auth = { auth_mode: "hmac", credential_name: "META_APP_SECRET", hmac_header: "X-Hub-Signature-256", hmac_algorithm: "sha256", hmac_prefix: "sha256=" };
  const db = fakeDb([custom("META_APP_SECRET", { value: "meta-secret" })]);

  test("valid signature over the raw body passes", async () => {
    expect(await validateWebhookAuth(auth, { "x-hub-signature-256": hubSig("meta-secret") }, BODY, db)).toBeNull();
  });
  test("other secret is rejected", async () => {
    expect(await validateWebhookAuth(auth, { "x-hub-signature-256": hubSig("other") }, BODY, db)).toBe("HMAC signature mismatch");
  });
  test("signature of re-serialized JSON is rejected (raw body is what counts)", async () => {
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 1);
    expect(await validateWebhookAuth(auth, { "x-hub-signature-256": hubSig("meta-secret", reserialized) }, BODY, db)).toBe("HMAC signature mismatch");
  });
  test("no credential and no inline secret fails closed", async () => {
    expect(await validateWebhookAuth(auth, { "x-hub-signature-256": hubSig("meta-secret") }, BODY, empty)).toBe("HMAC secret not configured");
  });
  test("legacy inline hmac_secret keeps working", async () => {
    expect(await validateWebhookAuth({ auth_mode: "hmac", hmac_secret: "inline" }, { "X-Hub-Signature-256": hubSig("inline") }, BODY, empty)).toBeNull();
  });
});

describe("header_token", () => {
  const auth = { auth_mode: "header_token", credential_name: "TOKEN", auth_header_name: "X-Api-Key" };
  const db = fakeDb([custom("TOKEN", { value: "tok-123" })]);
  test("credential token accepted, wrong or missing rejected", async () => {
    expect(await validateWebhookAuth(auth, { "x-api-key": "tok-123" }, BODY, db)).toBeNull();
    expect(await validateWebhookAuth(auth, { "x-api-key": "nope" }, BODY, db)).not.toBeNull();
    expect(await validateWebhookAuth(auth, {}, BODY, db)).not.toBeNull();
    expect(await validateWebhookAuth(auth, { "x-api-key": "tok-123" }, BODY, empty)).not.toBeNull();
  });
});

describe("basic_auth", () => {
  const auth = { auth_mode: "basic_auth", credential_name: "PASS", basic_username: "bot" };
  const db = fakeDb([custom("PASS", { value: "p:ss" })]);
  const basic = (u: string, p: string) => ({ authorization: "Basic " + btoa(`${u}:${p}`) });
  test("credential password accepted, wrong user/password rejected", async () => {
    expect(await validateWebhookAuth(auth, basic("bot", "p:ss"), BODY, db)).toBeNull();
    expect(await validateWebhookAuth(auth, basic("bot", "x"), BODY, db)).toBe("Invalid credentials");
    expect(await validateWebhookAuth(auth, basic("other", "p:ss"), BODY, db)).toBe("Invalid credentials");
    expect(await validateWebhookAuth(auth, basic("bot", ""), BODY, empty)).toBe("Basic auth password not configured");
  });
});

describe("polar / Standard Webhooks", () => {
  const now = Math.floor(Date.now() / 1000);
  const sign = (key: Uint8Array, id: string, ts: number, body = BODY) =>
    "v1," + createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  const headers = (sig: string, ts = now) => ({ "webhook-id": "msg_1", "webhook-timestamp": String(ts), "webhook-signature": sig });

  test("Polar SDK form: raw UTF-8 secret", async () => {
    const secret = "polar_whs_abc123";
    const sig = sign(new TextEncoder().encode(secret), "msg_1", now);
    const db = fakeDb([{ id: "p1", name: "polar-wh", type: "polar_webhook", data_encrypted: { secret } }]);
    expect(await validateWebhookAuth({ auth_mode: "polar", credential_name: "polar-wh" }, headers(sig), BODY, db)).toBeNull();
  });
  test("Standard Webhooks form: whsec_ + base64 key, multiple signatures", async () => {
    const keyBytes = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
    const secret = "whsec_" + btoa(String.fromCharCode(...keyBytes));
    const sig = sign(keyBytes, "msg_1", now);
    expect(await verifyStandardWebhook(secret, (n) => (headers(`v1,bogus ${sig}`) as any)[n] || "", BODY)).toBeNull();
  });
  test("wrong secret, old timestamp, missing headers, no credential", async () => {
    const key = new TextEncoder().encode("right");
    const get = (h: Record<string, string>) => (n: string) => h[n] || "";
    expect(await verifyStandardWebhook("wrong", get(headers(sign(key, "msg_1", now))), BODY)).toBe("Standard Webhooks signature mismatch");
    expect(await verifyStandardWebhook("right", get(headers(sign(key, "msg_1", now - 3600), now - 3600)), BODY)).toBe("Webhook timestamp too old (possible replay)");
    expect(await verifyStandardWebhook("right", get({}), BODY)).toBe("Missing webhook-id header");
    expect(await validateWebhookAuth({ auth_mode: "polar", credential_name: "x" }, headers("v1,a"), BODY, empty)).toBe("Polar webhook secret not configured. Create a polar_webhook credential.");
  });
  test("newline-joined payload (old node bug) does not verify", async () => {
    const key = new TextEncoder().encode("right");
    const bad = "v1," + createHmac("sha256", key).update(`msg_1\n${now}\n${BODY}`).digest("base64");
    expect(await verifyStandardWebhook("right", (n) => (headers(bad) as any)[n] || "", BODY)).toBe("Standard Webhooks signature mismatch");
  });
  test("key candidates are deduplicated and non-empty", () => {
    expect(standardWebhookKeyCandidates("whsec_AAAA").length).toBeGreaterThan(1);
    expect(standardWebhookKeyCandidates("").length).toBe(0);
  });
});

describe("stripe", () => {
  test("secret saved as a project secret (custom) is found as fallback", async () => {
    const secret = "whsec_stripe_test";
    const ts = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", secret).update(`${ts}.${BODY}`).digest("hex");
    const db = fakeDb([custom("STRIPE_WH", { value: secret })]);
    expect(await validateWebhookAuth({ auth_mode: "stripe", credential_name: "STRIPE_WH" }, { "stripe-signature": `t=${ts},v1=${v1}` }, BODY, db)).toBeNull();
    expect(await validateWebhookAuth({ auth_mode: "stripe", credential_name: "STRIPE_WH" }, { "stripe-signature": `t=${ts},v1=${v1}` }, BODY, empty)).toBe("Stripe webhook secret not configured. Create a stripe_webhook credential.");
  });
});
