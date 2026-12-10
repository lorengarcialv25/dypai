/**
 * Redacción de secretos en todo lo que sale del motor como traza (DYP-348).
 *
 * Un cliente encontró un token OAuth en claro en el historial de webhooks y en
 * las trazas de ejecución, y tuvo que rotarlo. No había ninguna capa que lo
 * ocultara: `${ secrets.X }` se resuelve dentro de los parámetros del nodo y
 * ese mismo objeto se archivaba en `nodes_inputs`; las salidas se guardaban
 * íntegras en `nodes_results`; el payload del webhook se persistía verbatim.
 *
 * Dos criterios, por este orden:
 *
 *  1. POR VALOR — cualquier cadena que contenga el valor de un secreto conocido
 *     (secretos del proyecto, credenciales resueltas) se sustituye por
 *     `[secret:NOMBRE]`. Es lo único que de verdad funciona: un token en una
 *     cabecera con nombre raro, dentro de una URL, o en el cuerpo de una
 *     respuesta.
 *  2. POR CLAVE — claves con pinta de secreto (authorization, token, api_key,
 *     password, secret, cookie, credential, private_key…) con valor de tipo
 *     string se sustituyen por `[REDACTED]`. Solo strings: `token_count` o
 *     `tokens_used` son números y no se tocan.
 *
 * Devuelve SIEMPRE una copia y nunca muta la entrada: los nodos siguientes
 * leen los resultados reales; solo la traza ve la versión redactada.
 */

export interface SecretSource {
  /** Nombre con el que se sustituye: `[secret:NOMBRE]`. */
  name: string;
  value: unknown;
}

export const REDACTED_KEY_PLACEHOLDER = "[REDACTED]";

/** Valores más cortos generan falsos positivos por todas partes («1234», «true»). */
export const MIN_SECRET_VALUE_LENGTH = 6;

const MAX_DEPTH = 32;

const SENSITIVE_SEGMENTS = new Set([
  "authorization",
  "token",
  "password",
  "passwd",
  "secret",
  "cookie",
  "credential",
  "credentials",
  "bearer",
]);

/** Compuestos que los separadores rompen en trozos inocentes: se miran pegados. */
const SENSITIVE_COMPACT = ["apikey", "privatekey", "setcookie", "authtoken", "accesskey", "secretkey"];

export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  const compact = lower.replace(/[^a-z0-9]/g, "");
  if (SENSITIVE_COMPACT.some((needle) => compact.includes(needle))) return true;
  return lower.split(/[^a-z0-9]+/).some((segment) => SENSITIVE_SEGMENTS.has(segment));
}

interface PreparedSecret {
  name: string;
  value: string;
}

function prepareSecrets(sources: Iterable<SecretSource>): PreparedSecret[] {
  const prepared: PreparedSecret[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    if (typeof source.value !== "string") continue;
    if (source.value.length < MIN_SECRET_VALUE_LENGTH) continue;
    if (seen.has(source.value)) continue;
    seen.add(source.value);
    prepared.push({ name: source.name, value: source.value });
  }
  // Los más largos primero: si un secreto contiene a otro, gana el grande.
  prepared.sort((a, b) => b.value.length - a.value.length);
  return prepared;
}

function redactString(text: string, secrets: PreparedSecret[]): string {
  let out = text;
  for (const secret of secrets) {
    if (out.includes(secret.value)) {
      out = out.split(secret.value).join(`[secret:${secret.name}]`);
    }
  }
  return out;
}

/**
 * Recoge, aplanando, todos los valores string de un objeto de credenciales
 * resueltas. Se usan solo POR VALOR, con nombre genérico: la traza no debe
 * decir ni siquiera cómo se llamaba el campo.
 */
export function collectCredentialValues(credentials: unknown, into: Set<string> = new Set()): Set<string> {
  const walk = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH || value === null || value === undefined) return;
    if (typeof value === "string") {
      if (value.length >= MIN_SECRET_VALUE_LENGTH) into.add(value);
      return;
    }
    if (typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const nested of Object.values(value as Record<string, unknown>)) walk(nested, depth + 1);
  };
  walk(credentials, 0);
  return into;
}

export function redactSecrets<T>(value: T, sources: Iterable<SecretSource> = []): T {
  const secrets = prepareSecrets(sources);
  // Ancestros del nodo actual, no «todo lo visto»: el mismo objeto colgado de
  // dos claves (nodes.X y vars.X apuntan al mismo resultado) es una referencia
  // compartida, no un ciclo, y hay que copiarlo las dos veces.
  const ancestors = new Set<object>();

  const walk = (node: unknown, depth: number, keyHint?: string): unknown => {
    if (node === null || node === undefined) return node;

    if (typeof node === "string") {
      if (keyHint !== undefined && isSensitiveKey(keyHint)) return REDACTED_KEY_PLACEHOLDER;
      return secrets.length > 0 ? redactString(node, secrets) : node;
    }
    if (typeof node === "number" || typeof node === "boolean") return node;
    if (typeof node === "bigint") return node.toString();
    if (typeof node === "function") return "[function]";
    if (typeof node !== "object") return String(node);

    if (node instanceof Date) return new Date(node.getTime());
    if (node instanceof Error) {
      return { name: node.name, message: redactString(node.message, secrets) };
    }
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      return `[binary ${(node as ArrayBufferView).byteLength ?? (node as ArrayBuffer).byteLength} bytes]`;
    }

    if (depth >= MAX_DEPTH) return "[truncated: max depth reached]";
    if (ancestors.has(node)) return "[truncated: circular]";
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(node as Record<string, unknown>)) {
        out[key] = walk(nested, depth + 1, key);
      }
      return out;
    } finally {
      ancestors.delete(node);
    }
  };

  return walk(value, 0) as T;
}
