import { describe, expect, test } from "bun:test";
import {
  decodeSecretCandidates,
  extractV1Signatures,
  timestampIsFresh,
  verifyStandardWebhook,
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
} from "../standard-webhooks";

const SECRET = "whsec_dGVzdC1zZWNyZXQtZm9yLWR5cC0zNzk=";
const NOW = 1_757_073_600; // fixed; never Date.now() in a test

/** Produce the signature a real sender would send, so tests prove interop. */
async function sign(secret: string, id: string, ts: string, body: string): Promise<string> {
  const material = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const bin = atob(material);
  const keyBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) keyBytes[i] = bin.charCodeAt(i);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

describe("extractV1Signatures", () => {
  test("accepts both v1, and v1= forms, and every signature during rotation", () => {
    expect(extractV1Signatures("v1,AAAA v1,BBBB")).toEqual(["AAAA", "BBBB"]);
    expect(extractV1Signatures("v1=AAAA")).toEqual(["AAAA"]);
  });

  test("falls back to a bare header value", () => {
    expect(extractV1Signatures("AAAA")).toEqual(["AAAA"]);
  });

  test("yields nothing for an empty header", () => {
    expect(extractV1Signatures("   ")).toEqual([]);
  });
});

describe("timestampIsFresh", () => {
  test("accepts the edges of the tolerance window", () => {
    expect(timestampIsFresh(String(NOW - WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS), NOW)).toBe(true);
    expect(timestampIsFresh(String(NOW + WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS), NOW)).toBe(true);
  });

  test("rejects replays outside the window, in both directions", () => {
    expect(timestampIsFresh(String(NOW - WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS - 1), NOW)).toBe(false);
    expect(timestampIsFresh(String(NOW + WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS + 1), NOW)).toBe(false);
  });

  test("rejects garbage rather than coercing it", () => {
    expect(timestampIsFresh("", NOW)).toBe(false);
    expect(timestampIsFresh("not-a-number", NOW)).toBe(false);
  });
});

describe("decodeSecretCandidates", () => {
  test("offers the raw form and the decoded form of a whsec_ secret", () => {
    const asText = decodeSecretCandidates(SECRET).map((c) => new TextDecoder().decode(c));
    // The verbatim string, so a secret stored raw still verifies...
    expect(asText).toContain(SECRET);
    // ...and the base64-decoded key bytes, which is what a real sender signs with.
    expect(asText).toContain("test-secret-for-dyp-379");
  });

  test("returns nothing for an empty secret", () => {
    expect(decodeSecretCandidates("")).toEqual([]);
  });
});

describe("verifyStandardWebhook", () => {
  const id = "msg_dyp379";
  const ts = String(NOW);
  const body = JSON.stringify({ user: { email: "a@b.test" }, email_data: { email_action_type: "signup" } });

  test("accepts a correctly signed request", async () => {
    const signature = await sign(SECRET, id, ts, body);
    expect(await verifyStandardWebhook({
      secret: SECRET, rawBody: body, webhookId: id, timestamp: ts, signature, nowSeconds: NOW,
    })).toBe(true);
  });

  test("refuses when no secret is configured, even with a well-formed signature", async () => {
    const signature = await sign(SECRET, id, ts, body);
    expect(await verifyStandardWebhook({
      secret: "", rawBody: body, webhookId: id, timestamp: ts, signature, nowSeconds: NOW,
    })).toBe(false);
  });

  test("refuses a request with no signature headers at all", async () => {
    expect(await verifyStandardWebhook({
      secret: SECRET, rawBody: body, webhookId: "", timestamp: "", signature: "", nowSeconds: NOW,
    })).toBe(false);
  });

  test("refuses a signature computed over a different body", async () => {
    const signature = await sign(SECRET, id, ts, body);
    expect(await verifyStandardWebhook({
      secret: SECRET, rawBody: body + " ", webhookId: id, timestamp: ts, signature, nowSeconds: NOW,
    })).toBe(false);
  });

  test("refuses a valid signature that is too old to be live traffic", async () => {
    const stale = String(NOW - WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS - 1);
    const signature = await sign(SECRET, id, stale, body);
    expect(await verifyStandardWebhook({
      secret: SECRET, rawBody: body, webhookId: id, timestamp: stale, signature, nowSeconds: NOW,
    })).toBe(false);
  });

  test("refuses a signature made with only the tail of an underscored secret", async () => {
    // A base64url secret legitimately contains "_". Accepting the bytes after the
    // last one would verify a signature made with a handful of bytes of key.
    const underscored = "whsec_aaaa_bb";
    const signature = await sign(`whsec_${btoa("bb")}`, id, ts, body);
    expect(await verifyStandardWebhook({
      secret: underscored, rawBody: body, webhookId: id, timestamp: ts, signature, nowSeconds: NOW,
    })).toBe(false);
  });

  test("refuses a signature made with a different secret", async () => {
    const signature = await sign("whsec_b3RoZXItc2VjcmV0", id, ts, body);
    expect(await verifyStandardWebhook({
      secret: SECRET, rawBody: body, webhookId: id, timestamp: ts, signature, nowSeconds: NOW,
    })).toBe(false);
  });

  test("refuses a whitespace-only secret", async () => {
    const signature = await sign(SECRET, id, ts, body);
    expect(await verifyStandardWebhook({
      secret: " ", rawBody: body, webhookId: id, timestamp: ts, signature, nowSeconds: NOW,
    })).toBe(false);
  });
});
