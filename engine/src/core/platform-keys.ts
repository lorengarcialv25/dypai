/**
 * platform-keys.ts — platform Fernet keys (PLATFORM_ENCRYPTION_KEY) with
 * zero-downtime rotation support.
 *
 * PLATFORM_ENCRYPTION_KEY is the primary key. PLATFORM_ENCRYPTION_KEYS_PREVIOUS
 * (optional, comma-separated) lists older keys that are still accepted for
 * DECRYPTION while the control-plane data is re-encrypted. Without it the
 * behaviour is the single-key one.
 *
 * Side-effect-free leaf (imports only node:crypto, fernet-nodejs, ./config and
 * ./logger) so project-config and config-crypto can both use it.
 */
import crypto from "node:crypto";
import { Fernet } from "fernet-nodejs";
import { getSettings } from "./config";
import { logger } from "./logger";

/**
 * A Fernet token is base64url(0x80 || ts(8) || iv(16) || ciphertext || hmac(32)),
 * so >= 57 bytes starting with version byte 0x80. Legacy plaintext values never
 * have that shape, which is what lets a failed decrypt be told apart from a
 * legacy value.
 */
export const looksLikeFernetToken = (token: string): boolean => {
  try {
    const buf = Buffer.from(token, "base64url");
    return buf.length >= 57 && buf[0] === 0x80;
  } catch {
    return false;
  }
};

/** sha256[:8] of the key's decoded bytes. Never log the key itself. */
export const keyFingerprint = (key: string): string =>
  crypto.createHash("sha256").update(Buffer.from(key, "base64url")).digest("hex").slice(0, 8);

/** Comma-separated list → trimmed, non-empty, unique entries. */
export function parseKeyList(raw: string | undefined | null): string[] {
  const out: string[] = [];
  for (const part of String(raw || "").split(",")) {
    const key = part.trim().replace(/^['"]|['"]$/g, "");
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

export class PlatformDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformDecryptError";
  }
}

let cached: { source: string; keys: string[]; fernets: Fernet[] } | null = null;

/**
 * [primary, ...previous] platform keys, deduplicated by their decoded bytes.
 * Empty when PLATFORM_ENCRYPTION_KEY is not set. Throws on an invalid key so a
 * typo in the secret fails loudly instead of silently dropping a key.
 */
export function platformFernetKeys(): string[] {
  return load().keys;
}

function load() {
  const s = getSettings() as any;
  const primary = String(s.PLATFORM_ENCRYPTION_KEY || "").trim();
  const previousRaw = String(s.PLATFORM_ENCRYPTION_KEYS_PREVIOUS || "");
  const source = `${primary}\u0000${previousRaw}`;
  if (cached && cached.source === source) return cached;

  const keys: string[] = [];
  const fernets: Fernet[] = [];
  const seen = new Set<string>();
  if (primary) {
    const candidates = [primary, ...parseKeyList(previousRaw)];
    candidates.forEach((key, i) => {
      const label = i === 0 ? "PLATFORM_ENCRYPTION_KEY" : `PLATFORM_ENCRYPTION_KEYS_PREVIOUS[${i}]`;
      let fernet: Fernet;
      try {
        fernet = new Fernet(key);
      } catch {
        throw new Error(`${label} is not a valid Fernet key`);
      }
      const fp = keyFingerprint(key);
      if (seen.has(fp)) return;
      seen.add(fp);
      keys.push(key);
      fernets.push(fernet);
    });
    if (keys.length > 1) {
      const [p, ...prev] = keys.map(keyFingerprint);
      logger.info(`Platform Fernet keys loaded: primary=${p} previous=${prev.join(",")}`);
    }
  }
  cached = { source, keys, fernets };
  return cached;
}

/**
 * Decrypt a control-plane value encrypted by Core's encrypt_data().
 *
 * - Not Fernet-shaped → legacy plaintext, returned as-is.
 * - Fernet-shaped and some platform key opens it → the plaintext (JSON-parsed
 *   when it is JSON, as Core stores json.dumps(value)).
 * - Fernet-shaped and NO key opens it (wrong/rotated key, corruption, or no key
 *   configured) → throws PlatformDecryptError. Never returns the ciphertext as
 *   if it were the secret.
 */
export function decryptPlatformValue(token: string, field = "value"): unknown {
  if (!looksLikeFernetToken(token)) return token;
  const { fernets } = load();
  if (fernets.length === 0) {
    throw new PlatformDecryptError(`Cannot decrypt ${field}: PLATFORM_ENCRYPTION_KEY not set`);
  }
  for (const f of fernets) {
    let plain: string;
    try {
      plain = f.decrypt(token);
    } catch {
      continue;
    }
    try {
      return JSON.parse(plain);
    } catch {
      return plain;
    }
  }
  throw new PlatformDecryptError(`Cannot decrypt ${field}: no platform key opens it`);
}
