/**
 * Secrets and signatures for webhook auth modes that reference a credential.
 *
 * The flow compiler (`.webhook({ verify: { mode, credential: "NAME" } })`) and
 * YAML endpoints only carry a credential NAME (or id) — never the inline
 * `hmac_secret` / `auth_header_value` / `basic_password` the node editor stores.
 * Every mode must resolve that credential, or the webhook rejects every
 * delivery with 401 (Meta/Instagram HMAC, 2026-11-13).
 */
import { sql } from "../core/db";
import { decryptData } from "../core/encryption";
import { logger } from "../core/logger";
import { timingSafeEqualStr } from "../core/security";

export type SqlTag = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;

const SECRET_FIELDS = [
  "value", "secret", "signingSecret", "signing_secret", "appSecret", "app_secret",
  "hmac_secret", "token", "password",
];

/** Plain string, or the first string field among the shapes credentials use. */
export function credentialSecretValue(decrypted: unknown): string | undefined {
  if (typeof decrypted === "string") return decrypted || undefined;
  if (decrypted && typeof decrypted === "object") {
    for (const key of SECRET_FIELDS) {
      const v = (decrypted as Record<string, unknown>)[key];
      if (typeof v === "string" && v) return v;
    }
  }
  return undefined;
}

/**
 * Secret referenced by credential: id first, then name (newest wins on
 * duplicate names). Any credential type — a Meta/GitHub app secret or a shared
 * token is normally saved as a plain project secret (`custom`, `{ value }`).
 * Never throws: an unreadable credential resolves to undefined (caller fails closed).
 */
export async function resolveWebhookCredentialSecret(
  authConfig: { credential_id?: string; credential_name?: string },
  db: SqlTag = sql as unknown as SqlTag,
): Promise<string | undefined> {
  const pick = (rows: any[]) => {
    const [cred] = rows;
    return cred ? credentialSecretValue(decryptData(cred.data_encrypted)) : undefined;
  };
  try {
    if (authConfig.credential_id) {
      const value = pick(await db`
        SELECT data_encrypted FROM system.credentials WHERE id = ${authConfig.credential_id}
      `);
      if (value) return value;
    }
    if (authConfig.credential_name) {
      const value = pick(await db`
        SELECT data_encrypted FROM system.credentials
        WHERE name = ${authConfig.credential_name}
        ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
        LIMIT 1
      `);
      if (value) return value;
    }
  } catch (err: any) {
    logger.error(`[Webhook] Failed to resolve webhook credential: ${err.message}`);
  }
  return undefined;
}

/** Credential first, then the legacy inline (possibly encrypted) node field. */
export async function resolveWebhookSecret(
  authConfig: { credential_id?: string; credential_name?: string },
  inline: string | undefined,
  db?: SqlTag,
): Promise<string | undefined> {
  const fromCredential = await resolveWebhookCredentialSecret(authConfig, db);
  if (fromCredential) return fromCredential;
  if (!inline) return undefined;
  try {
    return credentialSecretValue(decryptData(inline)) || inline;
  } catch {
    return undefined; // undecryptable Fernet token: fail closed, never use ciphertext
  }
}

/**
 * Standard Webhooks (Polar, Svix…): HMAC-SHA256 over
 * `${webhook-id}.${webhook-timestamp}.${rawBody}`, base64, header
 * `webhook-signature: v1,<sig> [v1,<sig2> …]`. Uses the RAW body.
 */
export async function verifyStandardWebhook(
  secret: string,
  getHeader: (name: string) => string,
  rawBody: string,
  nowSeconds = Date.now() / 1000,
): Promise<string | null> {
  const msgId = getHeader("webhook-id");
  const msgTimestamp = getHeader("webhook-timestamp");
  const sigHeader = getHeader("webhook-signature");
  if (!msgId) return "Missing webhook-id header";
  if (!msgTimestamp) return "Missing webhook-timestamp header";
  if (!sigHeader) return "Missing webhook-signature header";

  const ts = Number.parseInt(msgTimestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > 300) {
    return "Webhook timestamp too old (possible replay)";
  }

  const signed = new TextEncoder().encode(`${msgId}.${msgTimestamp}.${rawBody}`);
  const received = sigHeader.split(" ").filter((s) => s.startsWith("v1,")).map((s) => s.slice(3));
  for (const keyBytes of standardWebhookKeyCandidates(secret)) {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, signed);
    const expected = btoa(String.fromCharCode(...new Uint8Array(sig)));
    if (received.some((r) => timingSafeEqualStr(r, expected))) return null;
  }
  return "Standard Webhooks signature mismatch";
}

/**
 * Same key forms the Core API accepts for Polar (`webhooks_polar.py`): the raw
 * UTF-8 secret (Polar SDK), and with `whsec_`/`polar_whs_` stripped, each also
 * base64-decoded (Standard Webhooks / Svix). All derive from the one secret.
 */
export function standardWebhookKeyCandidates(secret: string): Uint8Array<ArrayBuffer>[] {
  const trimmed = secret.trim();
  const values = [trimmed];
  for (const prefix of ["whsec_", "polar_whs_"]) {
    if (trimmed.startsWith(prefix)) values.push(trimmed.slice(prefix.length));
  }
  const out: Uint8Array<ArrayBuffer>[] = [];
  const seen = new Set<string>();
  const add = (bytes: Uint8Array<ArrayBuffer>) => {
    const k = Array.from(bytes).join(",");
    if (bytes.length && !seen.has(k)) { seen.add(k); out.push(bytes); }
  };
  for (const v of values) {
    add(new TextEncoder().encode(v));
    try { add(Uint8Array.from(atob(v.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))); } catch { /* not base64 */ }
  }
  return out;
}
