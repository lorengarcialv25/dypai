/**
 * Fuentes de redacción para lo que el motor ARCHIVA (DYP-380).
 *
 * `WorkflowContext.secretSources()` solo existe dentro de la ejecución, y en
 * producción el webhook corre por el worker (`SYNC_RESPONSE_WITH_WORKERS`), a
 * veces en otro proceso: el router no puede alcanzar ese contexto, y devolver
 * los valores de los secretos por la cola sería peor que el propio fallo.
 *
 * Así que se releen de la BD en el momento de archivar. Una consulta, el mismo
 * conjunto que produce `secretSources()`, y sirve para los dos caminos de
 * ejecución (inline y worker).
 */
import { sql } from "./db";
import { decryptData } from "./encryption";
import { logger } from "./logger";
import { collectCredentialValues, type SecretSource } from "./redact-secrets";

/**
 * Los secrets de proyecto (`type='custom'`) se sustituyen por su nombre —
 * `[secret:STRIPE_KEY]` dice cuál se filtró. El resto de credenciales son
 * objetos (OAuth, básicas…): se aplanan a cada string que contienen, porque lo
 * que hay que tapar es el token, no la forma del objeto. Fue una credencial
 * OAuth la del incidente DYP-348.
 */
/** La parte con decisiones, separada de la consulta para poder probarla sin BD. */
export function buildRedactionSources(
  rows: Array<{ name: string | null; type: string | null; decrypted: unknown }>,
): SecretSource[] {
  const sources: SecretSource[] = [];
  const credentialValues = new Set<string>();

  for (const row of rows) {
    if (row.type === "custom") {
      const value =
        row.decrypted && typeof row.decrypted === "object" && "value" in row.decrypted
          ? (row.decrypted as any).value
          : row.decrypted;
      if (row.name && value != null) sources.push({ name: String(row.name), value });
      continue;
    }
    collectCredentialValues(row.decrypted, credentialValues);
  }

  for (const value of credentialValues) sources.push({ name: "credential", value });
  return sources;
}

export type RedactionSourceResult =
  | { complete: true; sources: SecretSource[] }
  | { complete: false; reason: "query_failed" | "timeout" | "decrypt_failed" };

/** Bound only the archival lookup, never the workflow or its side effects. */
export const REDACTION_LOAD_TIMEOUT_MS = 2_000;

export async function loadRedactionSources(timeoutMs = REDACTION_LOAD_TIMEOUT_MS): Promise<RedactionSourceResult> {
  const query = sql<{ name: string | null; type: string | null; data_encrypted: string }[]>`
    SELECT name, type, data_encrypted FROM system.credentials
  `;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const unavailable = (reason: "query_failed" | "timeout" | "decrypt_failed"): RedactionSourceResult => {
    // Never log exception text: database/decryption errors can contain data.
    logger.warn(`[RedactionSources] ARCHIVE_REDACTION_UNAVAILABLE reason=${reason}; archive content omitted`);
    return { complete: false, reason };
  };
  try {
    const rows = await Promise.race([
      Promise.resolve(query),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("Redaction lookup timed out"));
          // postgres.js 3.4.x Query.cancel() discards the canceller promise.
          // Wrap that callback so a failed auxiliary cancellation connection
          // cannot escape as an unhandled rejection. Keep cancel's one-shot cleanup.
          const pending = query as typeof query & { canceller: ((q: unknown) => unknown) | null };
          const cancel = pending.canceller;
          if (cancel) pending.canceller = q => Promise.resolve().then(() => cancel(q)).catch(() => {
            logger.warn("[RedactionSources] ARCHIVE_REDACTION_CANCEL_FAILED; archive content omitted");
          });
          query.cancel();
        }, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    try {
      const decoded = rows.map(row => ({ name: row.name, type: row.type, decrypted: decryptData(row.data_encrypted) }));
      return { complete: true, sources: buildRedactionSources(decoded) };
    } catch {
      // Partial sources do not prove that any part of the payload is safe.
      return unavailable("decrypt_failed");
    }
  } catch {
    return unavailable(timedOut ? "timeout" : "query_failed");
  } finally {
    clearTimeout(timer);
  }
}
