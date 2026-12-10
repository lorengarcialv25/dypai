/**
 * Cifrado de los secrets que el engine mete en el job hacia el bundler (viajan por Redis).
 * Espejo EXACTO de `dypai-cf-bundler/src/crypto.js` (AES-256-GCM, clave CF_JOB_SECRET_KEY
 * de 32 bytes base64, token = base64(iv(12) || authTag(16) || ciphertext)).
 * Aquí solo se cifra (el bundler descifra). Mantener el algoritmo idéntico en ambos lados.
 */
import { createCipheriv, randomBytes } from "node:crypto";

export function encryptJobSecrets(obj: Record<string, string>, keyB64: string): string {
  const key = Buffer.from(keyB64 || "", "base64");
  if (key.length !== 32) {
    throw new Error("CF_JOB_SECRET_KEY debe ser 32 bytes en base64 (openssl rand -base64 32)");
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj ?? {}), "utf8")), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}
