/**
 * Verificación de firmas Standard Webhooks.
 *
 * Réplica deliberada de la implementación del plano de control
 * (`platform/api/app/routers/webhooks_polar.py`) para que ambos extremos de la
 * plataforma acepten exactamente las mismas firmas: el contenido firmado es
 * `{id}.{timestamp}.{rawBody}`, HMAC-SHA256, digest en base64, comparado contra
 * cada `v1,<sig>` presente en la cabecera.
 */
import { timingSafeEqualStr } from "./security";

/** ±5 min. Igual que `_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS` en el plano de control. */
export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(value);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null; // no era base64 en esta forma
  }
}

/**
 * Un secreto Standard Webhooks llega en crudo, en base64, o con prefijo de
 * proveedor (`whsec_…`). Probamos todas las formas habituales para que un cambio
 * de prefijo no rechace tráfico legítimo en silencio.
 */
export function decodeSecretCandidates(secret: string): Uint8Array<ArrayBuffer>[] {
  const values: string[] = [secret.trim()];
  for (const prefix of ["whsec_", "polar_whs_"]) {
    if (secret.startsWith(prefix)) values.push(secret.slice(prefix.length).trim());
  }
  // Deliberately NOT a "everything after the last underscore" candidate, which the
  // control plane still has: base64url secrets contain `_`, so that candidate would
  // accept a signature made with only the tail bytes. The prefix branches above
  // already cover every real secret shape.

  const seen = new Set<string>();
  const out: Uint8Array<ArrayBuffer>[] = [];
  const push = (bytes: Uint8Array<ArrayBuffer> | null) => {
    if (!bytes || bytes.length === 0) return;
    const key = bytes.join(",");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(bytes);
  };

  const encoder = new TextEncoder();
  for (const value of values) {
    if (!value) continue;
    push(encoder.encode(value));
    const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
    push(base64ToBytes(padded));
    push(base64ToBytes(padded.replace(/-/g, "+").replace(/_/g, "/")));
  }
  return out;
}

/** Standard Webhooks admite `v1,<sig>` o `v1=<sig>`, repetido durante una rotación. */
export function extractV1Signatures(signatureHeader: string): string[] {
  const out: string[] = [];
  for (const match of signatureHeader.matchAll(/v1[=,]([A-Za-z0-9+/=_-]+)/g)) {
    out.push(match[1].trim());
  }
  if (out.length === 0 && signatureHeader.trim()) out.push(signatureHeader.trim());
  return out;
}

/** La ventana acota el replay: una firma capturada válida deja de servir en cuanto envejece. */
export function timestampIsFresh(timestamp: string, nowSeconds: number): boolean {
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(nowSeconds - ts) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS;
}

export interface StandardWebhookInput {
  secret: string;
  rawBody: string;
  webhookId: string;
  timestamp: string;
  signature: string;
  /** Se pasa como parámetro (no se lee el reloj aquí) para que sea testeable. */
  nowSeconds: number;
}

export async function verifyStandardWebhook(input: StandardWebhookInput): Promise<boolean> {
  const { secret, rawBody, webhookId, timestamp, signature, nowSeconds } = input;

  // Falla cerrado: sin secreto configurado, nadie puede demostrar nada.
  if (!secret || !webhookId || !timestamp || !signature) return false;
  if (!timestampIsFresh(timestamp, nowSeconds)) return false;

  const received = extractV1Signatures(signature);
  if (received.length === 0) return false;

  const signed = new TextEncoder().encode(`${webhookId}.${timestamp}.${rawBody}`);

  for (const candidate of decodeSecretCandidates(secret)) {
    const key = await crypto.subtle.importKey(
      "raw",
      candidate,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const mac = await crypto.subtle.sign("HMAC", key, signed);
    const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
    for (const one of received) {
      // Comparación en tiempo constante: evita un oráculo de temporización.
      if (timingSafeEqualStr(expected, one)) return true;
    }
  }
  return false;
}
