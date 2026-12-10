/**
 * config-crypto.ts — AES-256-GCM for the per-project config cache blob (C12).
 *
 * Extracted from project-config.ts into a side-effect-free LEAF module (imports
 * only node:crypto + ./config + the ./platform-keys leaf) so the widely-imported project-config hub — and
 * the realtime chain that depends on it (realtime.ts -> project-context.ts ->
 * project-config.ts) — no longer drags the Redis-side-effectful module into the
 * import graph. That circular edge produced an order-dependent
 * "Export named 'encryptCacheBlob' not found" failure in the full test suite (RT-3).
 *
 * The cached project config in the SHARED Redis contains per-project secrets
 * (jwt_secret, encryption_key, DB password, service_role). Encrypting the blob
 * with a process-level key means a Redis-only attacker (network misconfig /
 * leaked Redis creds, without code execution on a pod) cannot read tenant
 * secrets. The key derives from a process secret the engine already requires.
 */
import crypto from "node:crypto";
import { getSettings } from "./config";
import { parseKeyList } from "./platform-keys";

let cacheKeys: { source: string; keys: Buffer[] } | null = null;

/**
 * Cache keys, primary first. With PLATFORM_ENCRYPTION_KEY the previous platform
 * keys (PLATFORM_ENCRYPTION_KEYS_PREVIOUS) are also accepted for READING, so
 * during a key rotation pods on the new key still read what old pods wrote.
 * A blob no key opens is a cache miss (null): the config is fetched again
 * from the control plane, never trusted.
 */
function getConfigCacheKeys(): Buffer[] {
  const s = getSettings() as any;
  const secrets: string[] = s.PLATFORM_ENCRYPTION_KEY
    ? [String(s.PLATFORM_ENCRYPTION_KEY), ...parseKeyList(s.PLATFORM_ENCRYPTION_KEYS_PREVIOUS)]
    : [String(s.GOTRUE_JWT_SECRET || s.JWT_SECRET || s.SECRET_KEY || "")].filter(Boolean);
  const source = secrets.join("\u0000");
  if (cacheKeys && cacheKeys.source === source) return cacheKeys.keys;
  const keys = secrets.map((secret) => crypto.createHash("sha256").update(secret).digest());
  cacheKeys = { source, keys };
  return keys;
}

/** Encrypt a cache blob; returns plaintext untouched if no process key exists. */
export function encryptCacheBlob(plaintext: string): string {
  const [key] = getConfigCacheKeys();
  if (!key) return plaintext;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return "v1:" + Buffer.concat([iv, tag, enc]).toString("base64");
}

/**
 * Decrypt a cache blob. Returns null (cache miss) when no key opens it.
 * Unencrypted blobs are only accepted by a process that has no key at all:
 * with a key, a plaintext entry in the shared Redis can only be a forgery
 * (e.g. a chosen jwt_secret) and must not be trusted.
 */
export function decryptCacheBlob(blob: string): string | null {
  const keys = getConfigCacheKeys();
  if (!blob.startsWith("v1:")) return keys.length ? null : blob;
  if (!keys.length) return null;
  const raw = Buffer.from(blob.slice(3), "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  for (const key of keys) {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
    } catch {
      // try the next key
    }
  }
  return null;
}
