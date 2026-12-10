/**
 * Descompresión gzip acotada para `file_extract`.
 *
 * El caso que la pide: los informes de Amazon (SP-API) llegan comprimidos como
 * CONTENIDO — el documento trae `compressionAlgorithm: GZIP` y no la cabecera
 * `Content-Encoding`, así que `fetch` no los descomprime y el consumidor tiene
 * que hacerlo. DYP-272.
 *
 * La primitiva no la escribimos nosotros: `node:zlib` acepta `maxOutputLength`
 * (Bun lo implementa) y aborta con `ERR_BUFFER_TOO_LARGE` en cuanto la salida
 * pasa del techo, en vez de comerse la memoria. Una bomba de 200 KB que se
 * convierte en 200 MB muere en el techo. Escribir un contador propio en
 * streaming sería reimplementar peor algo que ya está en el runtime.
 *
 * Un gzip de un solo nivel está acotado por naturaleza: deflate no pasa de
 * ~1032:1. Lo peligroso es el anidamiento, y eso lo corta la profundidad 1.
 */
import { gunzipSync } from "node:zlib";
import { applyLimit, FileExtractLimitExceeded, type FileExtractLimits } from "./limits";

/** Firma de gzip: 1f 8b. */
export function looksLikeGzip(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Descomprime un gzip contra el techo de bytes descomprimidos.
 *
 * A diferencia del resto de límites, este NO tiene modo shadow: shadow existe
 * para no cortarle a un cliente algo que ayer le funcionaba, y hasta hoy este
 * nodo no descomprimía nada. Un camino nuevo puede nacer aplicando el límite.
 */
export function gunzipBounded(bytes: Buffer, limits: FileExtractLimits): Buffer {
  try {
    return gunzipSync(bytes, { maxOutputLength: limits.maxDecompressedBytes });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new FileExtractLimitExceeded(
        "decompressed_size",
        limits.maxDecompressedBytes + 1,
        limits.maxDecompressedBytes,
        "The gzip stream expands past the allowed size.",
      );
    }
    throw new Error(
      `Could not decompress the gzip file: ${(error as Error)?.message || "unknown error"}`,
    );
  }
}

/**
 * Quita la envoltura gzip, si la hay, y devuelve los bytes de dentro.
 *
 * gzip no es un formato de documento, es un sobre: se abre ANTES de decidir si
 * lo de dentro es un CSV o un XLSX, y por eso funciona igual con `format: auto`
 * que con un formato explícito.
 *
 * Profundidad 1 a propósito: si dentro hay otro gzip, error. No hay caso de uso
 * legítimo para el anidamiento y sí es el camino de la bomba.
 */
export function unwrapGzip(
  bytes: Buffer,
  limits: FileExtractLimits,
): { bytes: Buffer; compression?: "gzip" } {
  if (!looksLikeGzip(bytes)) return { bytes };

  applyLimit(limits, {
    limit: "input_size",
    observed: bytes.byteLength,
    allowed: limits.maxInputBytes,
    context: { source: "gzip_envelope" },
  });

  const inner = gunzipBounded(bytes, limits);

  if (looksLikeGzip(inner)) {
    throw new Error(
      "Nested gzip is not supported: decompress it to a single file before extracting.",
    );
  }

  return { bytes: inner, compression: "gzip" };
}

/**
 * Nombre del fichero sin la extensión `.gz`, para que la detección por
 * extensión vea el formato de dentro (`ventas.tsv.gz` → `ventas.tsv`).
 */
export function stripGzipExtension(filename?: string): string | undefined {
  if (!filename) return filename;
  return /\.(gz|gzip)$/i.test(filename) ? filename.replace(/\.(gz|gzip)$/i, "") : filename;
}
