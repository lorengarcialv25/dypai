/**
 * Descompresión gzip acotada para el código de proyecto (`ctx.compress`).
 *
 * Por qué existe: Amazon SP-API —y muchas otras— entregan los documentos
 * comprimidos COMO CONTENIDO, con `compressionAlgorithm: GZIP` y sin cabecera
 * `Content-Encoding`, así que ningún cliente HTTP los descomprime por
 * negociación. Sin esto, la única salida del cliente era bajar el fichero
 * fuera de la plataforma. DYP-277.
 *
 * Dónde corre: esta implementación es la del runtime **en proceso** (VM
 * legacy, engines dedicados). En Compute la descompresión ocurre DENTRO del
 * isolate, con `DecompressionStream`, y no pasa por aquí — a propósito: un
 * helper de descompresión en el puente RPC pondría la expansión de bytes
 * ajenos en el proceso compartido, que es justo lo que evita DYP-271.
 *
 * Por eso el tope no es opcional. `maxOutputLength` de `node:zlib` aborta con
 * `ERR_BUFFER_TOO_LARGE` en cuanto la salida lo cruza, en vez de materializar
 * el resto: una bomba de 200 KB que se convierte en 200 MB muere en el techo.
 */
import { gunzipSync } from "node:zlib";

/** Techo por defecto de bytes descomprimidos. */
export const SANDBOX_GUNZIP_MAX_BYTES = 16 * 1024 * 1024;

export interface GunzipOptions {
  /** `text` (por defecto) devuelve UTF-8; `bytes` devuelve base64. */
  as?: "text" | "bytes";
  maxBytes?: number;
}

/** Firma de gzip: 1f 8b. */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Acepta lo que devuelven `ctx.http` y `ctx.storage.read` en modo bytes (base64) o bytes crudos. */
export function toBytes(input: unknown): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (input instanceof ArrayBuffer) return Buffer.from(new Uint8Array(input));
  if (typeof input === "string") return Buffer.from(input, "base64");
  throw new Error("ctx.compress.gunzip() expects base64 text, a Uint8Array or an ArrayBuffer.");
}

export function gunzipBounded(input: unknown, options?: GunzipOptions): string {
  const maxBytes = Math.max(1, Math.floor(options?.maxBytes ?? SANDBOX_GUNZIP_MAX_BYTES));
  const bytes = toBytes(input);

  if (!isGzip(bytes)) {
    throw new Error("ctx.compress.gunzip(): the input is not gzip (it does not start with 1f 8b).");
  }

  let out: Buffer;
  try {
    out = gunzipSync(bytes, { maxOutputLength: maxBytes });
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error(
        `ctx.compress.gunzip(): the data expands past the ${Math.round(maxBytes / 1024 / 1024)} MB limit. `
        + "Decompress it outside the workflow, or process the report in parts.",
      );
    }
    throw new Error(`ctx.compress.gunzip(): could not decompress — ${(error as Error)?.message || "unknown error"}`);
  }

  return options?.as === "bytes" ? out.toString("base64") : out.toString("utf8");
}
