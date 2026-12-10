/** HM-779: Telegram, Twilio and WhatsApp trigger webhooks verify the provider signature. */
import { describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { computeTwilioSignature, deriveTelegramSecretToken } from "../../core/webhook-signing";
import { findProviderTrigger, unverifiedSigningProvider, verifyProviderWebhook, verifyTwilioSignature } from "../provider-webhook-signatures";

const JWT = "project-jwt-secret";
const BASE = "https://2e572eed.dypai.dev";

function fakeDb(rows: Array<{ id: string; name: string; type: string; data_encrypted: string }>) {
  return async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join("?");
    let out = rows;
    if (text.includes("type = 'twilio'")) out = out.filter((r) => r.type === "twilio");
    if (text.includes("WHERE id =")) return out.filter((r) => r.id === values[0]);
    if (text.includes("WHERE name =")) return out.filter((r) => r.name === values[0]).slice(0, 1);
    return [];
  };
}
const empty = fakeDb([]);
const base = { webhookName: "hook", rawQuery: "", engineBaseUrl: BASE, jwtSecret: JWT };

describe("findProviderTrigger", () => {
  test("detects provider trigger nodes by node_type/type/function", () => {
    expect(findProviderTrigger({ nodes: [{ type: "telegram_trigger", parameters: { credential_id: "c" } }] })).toEqual({ type: "telegram_trigger", parameters: { credential_id: "c" } });
    expect(findProviderTrigger({ nodes: [{ node_type: "twilio-trigger" }] })?.type).toBe("twilio_trigger");
    expect(findProviderTrigger({ nodes: [{ function: "whatsapp.trigger" }] })?.type).toBe("whatsapp_trigger");
  });
  test("flow-native webhook falls back to the table provider", () => {
    expect(findProviderTrigger({ execution_config: {} }, "whatsapp_trigger")?.type).toBe("whatsapp_trigger");
    expect(findProviderTrigger({ nodes: [{ type: "webhook_trigger" }] }, "webhook_trigger")).toBeNull();
  });
});

describe("telegram", () => {
  const trigger = { type: "telegram_trigger" as const, parameters: {} };
  const token = deriveTelegramSecretToken(JWT, "hook");
  test("registered secret_token accepted, wrong or missing rejected", async () => {
    const run = (h: Record<string, string>) => verifyProviderWebhook({ ...base, trigger, headers: h, rawBody: "{}", contentType: "application/json", db: empty });
    expect(await run({ "x-telegram-bot-api-secret-token": token })).toBeNull();
    expect(await run({ "x-telegram-bot-api-secret-token": "forged" })).toBe("Telegram secret token mismatch");
    expect(await run({})).toContain("Missing X-Telegram-Bot-Api-Secret-Token");
  });
});

describe("twilio", () => {
  const AUTH = "twilio-auth-token";
  const db = fakeDb([{ id: "tw1", name: "Twilio", type: "twilio", data_encrypted: JSON.stringify({ accountSid: "AC1", authToken: AUTH }) }]);
  const trigger = { type: "twilio_trigger" as const, parameters: { credential_id: "tw1" } };

  test("JSON (Event Streams): bodySHA256 in the URL + signature over the URL", async () => {
    const body = '[{"type":"com.twilio.messaging.inbound-message.received","data":{"body":"hola"}}]';
    const hash = createHash("sha256").update(body).digest("hex");
    const query = `?bodySHA256=${hash}`;
    const signature = computeTwilioSignature(AUTH, `${BASE}/api/v0/webhooks/hook${query}`, {});
    const run = (sig: string, rawBody = body, rawQuery = query) =>
      verifyProviderWebhook({ ...base, rawQuery, trigger, headers: { "x-twilio-signature": sig }, rawBody, contentType: "application/json", db });
    expect(await run(signature)).toBeNull();
    expect(await run("forged")).toBe("Twilio signature mismatch");
    expect(await run(signature, body.replace("hola", "adios"))).toBe("Twilio body hash mismatch");
    expect(await run(signature, body, "")).toBe("Twilio JSON request without bodySHA256");
  });

  test("form-encoded: signature over URL + sorted params", () => {
    const url = `${BASE}/api/v0/webhooks/hook`;
    const body = "From=%2B34600000000&Body=hola";
    const sig = computeTwilioSignature(AUTH, url, { From: "+34600000000", Body: "hola" });
    expect(verifyTwilioSignature(AUTH, url, body, "application/x-www-form-urlencoded", sig)).toBeNull();
    expect(verifyTwilioSignature(AUTH, url, "From=%2B34600000000&Body=otro", "application/x-www-form-urlencoded", sig)).toBe("Twilio signature mismatch");
    expect(verifyTwilioSignature(AUTH, url, body, "application/x-www-form-urlencoded", "")).toBe("Missing X-Twilio-Signature header");
  });

  test("missing credential or base URL fails closed", async () => {
    const h = { "x-twilio-signature": "x" };
    expect(await verifyProviderWebhook({ ...base, trigger, headers: h, rawBody: "{}", contentType: "application/json", db: empty })).toBe("Twilio credential not found for signature verification");
    expect(await verifyProviderWebhook({ ...base, engineBaseUrl: "", trigger, headers: h, rawBody: "{}", contentType: "application/json", db })).toContain("Engine base URL unknown");
  });
});

describe("whatsapp (Meta)", () => {
  const BODY = '{"object":"whatsapp_business_account","entry":[]}';
  const sign = (secret: string) => "sha256=" + createHmac("sha256", secret).update(BODY).digest("hex");
  const db = fakeDb([{ id: "s1", name: "META_APP_SECRET", type: "custom", data_encrypted: "meta-app-secret" }]);
  const trigger = { type: "whatsapp_trigger" as const, parameters: { credential: "META_APP_SECRET" } };
  const run = (h: Record<string, string>, d = db, t = trigger) =>
    verifyProviderWebhook({ ...base, trigger: t, headers: h, rawBody: BODY, contentType: "application/json", db: d });

  test("valid Meta signature accepted, forged or missing rejected", async () => {
    expect(await run({ "x-hub-signature-256": sign("meta-app-secret") })).toBeNull();
    expect(await run({ "x-hub-signature-256": sign("other") })).toBe("Meta signature mismatch");
    expect(await run({})).toBe("Missing X-Hub-Signature-256 header");
  });

  test("no App Secret configured fails closed", async () => {
    expect(await run({ "x-hub-signature-256": sign("meta-app-secret") }, empty)).toContain("WhatsApp webhook without Meta App Secret");
    expect(await run({ "x-hub-signature-256": sign("meta-app-secret") }, db, { type: "whatsapp_trigger", parameters: {} })).toContain("WhatsApp webhook without Meta App Secret");
  });
});

describe("signing providers must declare verify", () => {
  const flow = (webhook: Record<string, unknown>) => ({ execution_config: { triggers: { webhook } } });
  test("stripe/polar/whatsapp/instagram flow webhooks are flagged", () => {
    expect(unverifiedSigningProvider(flow({ enabled: true, provider: "stripe", event: "checkout.session.completed" }))).toBe("stripe");
    expect(unverifiedSigningProvider(flow({ enabled: true, provider: "Instagram" }))).toBe("instagram");
    expect(unverifiedSigningProvider(flow({ enabled: true, provider: "polar" }))).toBe("polar");
  });
  test("custom providers, disabled webhooks and node workflows are not", () => {
    expect(unverifiedSigningProvider(flow({ enabled: true, provider: "custom" }))).toBeNull();
    expect(unverifiedSigningProvider(flow({ enabled: true, provider: "cal" }))).toBeNull();
    expect(unverifiedSigningProvider(flow({ enabled: false, provider: "stripe" }))).toBeNull();
    expect(unverifiedSigningProvider({ nodes: [{ type: "webhook_trigger" }] })).toBeNull();
  });
});
