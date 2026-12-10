/**
 * Provider signatures for trigger webhooks (HM-779).
 *
 * Telegram, Twilio and WhatsApp (Meta) triggers were accepted unsigned: the
 * Telegram check was opt-in (off in prod), Twilio's helper was never called and
 * WhatsApp had nowhere to keep the Meta App Secret. Anyone who knew the URL
 * could inject messages into the flow. Each provider is now verified with its
 * own scheme, fail closed. A webhook that already verifies a signature through
 * its auth config (verify: hmac/stripe/…) is not checked twice.
 */
import crypto from "node:crypto";
import { sql } from "../core/db";
import { decryptData } from "../core/encryption";
import { timingSafeEqualStr } from "../core/security";
import { computeTwilioSignature, deriveTelegramSecretToken } from "../core/webhook-signing";
import { resolveWebhookCredentialSecret, type SqlTag } from "./webhook-auth-secrets";

export type ProviderTrigger = "telegram_trigger" | "twilio_trigger" | "whatsapp_trigger";

const PROVIDER_TRIGGERS = new Set<string>(["telegram_trigger", "twilio_trigger", "whatsapp_trigger"]);

function normalizeNodeType(value: unknown): string {
  return String(value || "").trim().toLowerCase().replace(/[.\-]/g, "_");
}

/** First provider trigger node in the workflow, with its parameters. */
export function findProviderTrigger(
  workflowCode: unknown,
  tableProvider?: string | null,
): { type: ProviderTrigger; parameters: Record<string, any> } | null {
  const nodes = (workflowCode as any)?.nodes;
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      const type = normalizeNodeType(node?.node_type || node?.type || node?.function);
      if (PROVIDER_TRIGGERS.has(type)) {
        return { type: type as ProviderTrigger, parameters: (node?.parameters && typeof node.parameters === "object") ? node.parameters : {} };
      }
    }
  }
  // Flow-native webhooks have no trigger node; system.webhooks.provider still
  // says which provider calls them (Meta's GET verification relies on it).
  const provider = normalizeNodeType(tableProvider);
  if (provider === "whatsapp_trigger") return { type: "whatsapp_trigger", parameters: {} };
  return null;
}

export type ProviderVerifyInput = {
  trigger: { type: ProviderTrigger; parameters: Record<string, any> };
  webhookName: string;
  headers: Record<string, string>;
  rawBody: string;
  contentType: string;
  /** Raw query string of the request, still URL-encoded, with or without "?". */
  rawQuery: string;
  engineBaseUrl: string;
  jwtSecret: string;
  db?: SqlTag;
};

const header = (headers: Record<string, string>, name: string) =>
  headers[name] || headers[name.toLowerCase()] || "";

async function twilioAuthToken(credentialId: unknown, db: SqlTag): Promise<string | undefined> {
  if (typeof credentialId !== "string" || !credentialId) return undefined;
  try {
    const [cred] = await db`
      SELECT data_encrypted FROM system.credentials WHERE id = ${credentialId} AND type = 'twilio'
    `;
    let data = cred ? decryptData(cred.data_encrypted) : null;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch { data = null; }
    }
    const token = data && typeof data === "object" ? (data as any).authToken : undefined;
    return typeof token === "string" && token ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Twilio signs `url` (+ sorted form params). For JSON bodies it appends
 * `bodySHA256=<hex sha256(body)>` to the URL and signs the URL alone.
 */
export function verifyTwilioSignature(
  authToken: string,
  url: string,
  rawBody: string,
  contentType: string,
  signature: string,
): string | null {
  if (!signature) return "Missing X-Twilio-Signature header";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(rawBody)) params[key] = value;
    return timingSafeEqualStr(signature, computeTwilioSignature(authToken, url, params)) ? null : "Twilio signature mismatch";
  }
  const query = url.includes("?") ? new URLSearchParams(url.slice(url.indexOf("?") + 1)) : new URLSearchParams();
  const bodyHash = query.get("bodySHA256") || "";
  if (!bodyHash) return "Twilio JSON request without bodySHA256";
  const actualHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  if (!timingSafeEqualStr(bodyHash.toLowerCase(), actualHash)) return "Twilio body hash mismatch";
  return timingSafeEqualStr(signature, computeTwilioSignature(authToken, url, {})) ? null : "Twilio signature mismatch";
}

export function verifyMetaSignature(appSecret: string, rawBody: string, signature: string): string | null {
  if (!signature) return "Missing X-Hub-Signature-256 header";
  const expected = "sha256=" + crypto.createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  return timingSafeEqualStr(signature, expected) ? null : "Meta signature mismatch";
}

/** null when the delivery is authentic; otherwise a log-safe reason (never a secret). */
export async function verifyProviderWebhook(input: ProviderVerifyInput): Promise<string | null> {
  const db = input.db ?? (sql as unknown as SqlTag);
  const { trigger, headers } = input;

  switch (trigger.type) {
    case "telegram_trigger": {
      // activate() registers this exact token with setWebhook (secret_token).
      const expected = deriveTelegramSecretToken(input.jwtSecret, input.webhookName);
      const provided = header(headers, "X-Telegram-Bot-Api-Secret-Token");
      if (!provided) return "Missing X-Telegram-Bot-Api-Secret-Token (re-publish to re-register the bot webhook)";
      return timingSafeEqualStr(provided, expected) ? null : "Telegram secret token mismatch";
    }

    case "twilio_trigger": {
      const authToken = await twilioAuthToken(trigger.parameters.credential_id, db);
      if (!authToken) return "Twilio credential not found for signature verification";
      if (!input.engineBaseUrl) return "Engine base URL unknown; cannot rebuild the signed Twilio URL";
      // Same URL activate() registered as the Event Streams sink destination.
      const query = input.rawQuery ? (input.rawQuery.startsWith("?") ? input.rawQuery : `?${input.rawQuery}`) : "";
      const url = `${input.engineBaseUrl.replace(/\/+$/, "")}/api/v0/webhooks/${input.webhookName}${query}`;
      return verifyTwilioSignature(authToken, url, input.rawBody, input.contentType, header(headers, "X-Twilio-Signature"));
    }

    case "whatsapp_trigger": {
      const appSecret = await resolveWebhookCredentialSecret(
        {
          credential_id: typeof trigger.parameters.credential_id === "string" ? trigger.parameters.credential_id : undefined,
          credential_name: typeof trigger.parameters.credential === "string" ? trigger.parameters.credential : undefined,
        },
        db,
      );
      if (!appSecret) {
        return "WhatsApp webhook without Meta App Secret: set verify { mode: 'hmac', credential } or the trigger's App Secret credential";
      }
      return verifyMetaSignature(appSecret, input.rawBody, header(headers, "X-Hub-Signature-256"));
    }
  }
}

/**
 * Providers that ALWAYS sign their deliveries. A flow webhook that declares one
 * of them (`.webhook({ provider: "stripe" })`) but no `verify` would act on any
 * forged POST — e.g. mark a subscription paid from a fake
 * checkout.session.completed (seen in
 * production). Such webhooks are rejected until they declare `verify`.
 */
const SIGNING_PROVIDERS = new Set(["stripe", "polar", "whatsapp", "instagram", "meta"]);

export function unverifiedSigningProvider(workflowCode: unknown): string | null {
  const webhook = (workflowCode as any)?.execution_config?.triggers?.webhook;
  if (!webhook || typeof webhook !== "object" || webhook.enabled !== true) return null;
  const provider = String(webhook.provider || "").trim().toLowerCase();
  return SIGNING_PROVIDERS.has(provider) ? provider : null;
}
