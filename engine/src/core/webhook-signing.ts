import crypto from "node:crypto";

/**
 * Deterministic Telegram webhook secret_token derived from the project secret +
 * webhook name. The telegram trigger's activate() sets it via setWebhook, and
 * the inbound router recomputes it to verify the X-Telegram-Bot-Api-Secret-Token
 * header — so no per-webhook secret needs to be persisted. Telegram allows
 * [A-Za-z0-9_-]{1,256}; a hex digest fits.
 */
export function deriveTelegramSecretToken(projectSecret: string, webhookName: string): string {
  return crypto
    .createHmac("sha256", String(projectSecret || ""))
    .update(`telegram-webhook:${webhookName}`)
    .digest("hex");
}

/**
 * Twilio request signature: base64(HMAC-SHA1(authToken, url + sorted(key+value)))
 * over the request URL and its POST params, used to verify X-Twilio-Signature.
 * (Classic form-param scheme per Twilio's docs; Event Streams JSON sinks may
 * differ, so router verification is opt-in.)
 */
export function computeTwilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  let data = url;
  for (const key of Object.keys(params).sort()) data += key + params[key];
  return crypto.createHmac("sha1", String(authToken || "")).update(data, "utf8").digest("base64");
}
