import { Fernet } from 'fernet-nodejs';
import { getSettings } from './config';
import { currentEncryptionKey } from './current-project';
import { logger } from './logger';
import { looksLikeFernetToken } from './platform-keys';

const settings = getSettings();

/**
 * Desencripta datos que fueron encriptados con Fernet (Python).
 * Retorna el objeto/valor original. Valores legacy NO cifrados (sin forma de
 * token Fernet) se devuelven tal cual. Un token Fernet que no se puede descifrar
 * (clave ausente/rotada o corrupción) LANZA — nunca se devuelve el ciphertext
 * como si fuera el valor en claro.
 */
export const decryptData = (token: string | null): any => {
  if (!token) return null;

  const isFernet = looksLikeFernetToken(token);
  const encryptionKey = currentEncryptionKey();

  if (!encryptionKey) {
    if (isFernet) {
      logger.error("Cannot decrypt Fernet credential: encryption key not configured");
      throw new Error("Cannot decrypt credential: encryption key not configured.");
    }
    return token; // valor legacy sin cifrar
  }

  try {
    const f = new Fernet(encryptionKey);
    const decrypted = f.decrypt(token);

    if (decrypted) {
      // El Control Plane guarda JSON encriptado; intentar parsearlo.
      try {
        return JSON.parse(decrypted);
      } catch {
        return decrypted;
      }
    }
    if (isFernet) throw new Error("Cannot decrypt credential: empty plaintext.");
    return token;
  } catch (error: any) {
    // Un token con forma Fernet que falla al descifrar es un fallo real (clave
    // incorrecta/rotada o corrupción): nunca caer al ciphertext (M14 fail-open).
    if (isFernet) {
      logger.error("Cannot decrypt Fernet credential:", error?.message || error);
      throw error instanceof Error ? error : new Error("Cannot decrypt credential.");
    }
    // No es un token Fernet → dato legacy en claro, se devuelve tal cual.
    return token;
  }
};

/**
 * Encripta datos con Fernet (compatible con Python).
 * Usado para actualizar tokens OAuth2 desde el engine.
 */
export const encryptData = (data: any): string | null => {
  const encryptionKey = currentEncryptionKey();
  if (!encryptionKey) {
    logger.warn("ENCRYPTION_KEY not configured, cannot encrypt data");
    return null;
  }

  try {
    const f = new Fernet(encryptionKey);
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    return f.encrypt(payload);
  } catch (error) {
    logger.error("Failed to encrypt data:", error);
    return null;
  }
};
