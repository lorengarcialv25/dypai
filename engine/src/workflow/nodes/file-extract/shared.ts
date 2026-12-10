import * as path from "path";
import { z } from "zod";
import type { StorageClient } from "../../../core/storage";
import type { NodeExecutionContext } from "../types";
import { applyLimit, type FileExtractLimits } from "./limits";
import { stripGzipExtension, unwrapGzip } from "./decompress";
import { inspectZip, looksLikeZip } from "./zip-inspect";

export const FILE_FORMATS = ["auto", "pdf", "docx", "xlsx", "csv", "html"] as const;
export type FileFormat = (typeof FILE_FORMATS)[number];
export type ResolvedFormat = Exclude<FileFormat, "auto">;

export const BooleanLikeSchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  return value;
}, z.boolean());

export const FileExtractInputSchema = z.object({
  bucket: z.string().default("dypai-storage"),
  file_path: z.string().optional(),
  file_id: z.string().optional(),
  base64: z.string().optional(),
  format: z.enum(FILE_FORMATS).default("auto"),
  max_chars: z.coerce.number().int().positive().optional(),
  output: z.enum(["text", "html", "tables", "both"]).default("text"),
  delimiter: z.string().optional(),
  has_header: BooleanLikeSchema.default(true),
  columns: z.array(z.string()).optional(),
  sheet: z.union([z.string(), z.number()]).optional(),
  header_row: z.coerce.number().int().positive().default(1),
  range: z.string().optional(),
});

export type FileExtractInput = z.infer<typeof FileExtractInputSchema>;

export interface LoadedFile {
  bytes: Buffer;
  filename?: string;
  mimeType?: string;
  /** Envoltura que se le quitó al fichero antes de mirar qué era. */
  compression?: "gzip";
}

export interface FileExtractActionContext extends NodeExecutionContext {
  input: FileExtractInput;
  file: LoadedFile;
  format: ResolvedFormat;
}

const EXTENSION_FORMAT: Record<string, ResolvedFormat> = {
  ".pdf": "pdf",
  ".docx": "docx",
  ".xlsx": "xlsx",
  ".xlsm": "xlsx",
  ".xlsb": "xlsx",
  ".xls": "xlsx",
  ".ods": "xlsx",
  ".csv": "csv",
  ".tsv": "csv",
  ".htm": "html",
  ".html": "html",
};

const MIME_FORMAT: Record<string, ResolvedFormat> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xlsx",
  "application/vnd.oasis.opendocument.spreadsheet": "xlsx",
  "text/csv": "csv",
  "text/tab-separated-values": "csv",
  "text/html": "html",
  "application/xhtml+xml": "html",
};

const ENVELOPE_MIME_TYPES = new Set([
  "application/gzip",
  "application/x-gzip",
  "application/octet-stream",
]);

function decodeBase64Content(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUrlMatch = /^data:[^;]+;base64,(.+)$/i.exec(trimmed);
  const payload = dataUrlMatch ? dataUrlMatch[1] : trimmed;
  return Buffer.from(payload, "base64");
}

function formatFromExtension(filename?: string): ResolvedFormat | undefined {
  if (!filename?.trim()) return undefined;
  const ext = path.extname(filename.trim()).toLowerCase();
  return EXTENSION_FORMAT[ext];
}

function formatFromMime(mimeType?: string): ResolvedFormat | undefined {
  if (!mimeType?.trim()) return undefined;
  const normalized = mimeType.trim().toLowerCase().split(";")[0];
  return MIME_FORMAT[normalized];
}

function formatFromMagicBytes(bytes: Buffer): ResolvedFormat | undefined {
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "%PDF") {
    return "pdf";
  }
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    // ZIP container — could be docx or xlsx; prefer explicit format when ambiguous.
    return undefined;
  }
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString("utf8").trimStart();
  if (/^<!doctype html/i.test(head) || /^<html[\s>]/i.test(head)) {
    return "html";
  }
  return undefined;
}

export function resolveFormat(
  explicit: FileFormat,
  filename?: string,
  mimeType?: string,
  bytes?: Buffer,
): ResolvedFormat {
  if (explicit !== "auto") {
    return explicit;
  }

  const fromExt = formatFromExtension(filename);
  if (fromExt) return fromExt;

  const fromMime = formatFromMime(mimeType);
  if (fromMime) return fromMime;

  if (bytes) {
    const fromMagic = formatFromMagicBytes(bytes);
    if (fromMagic) return fromMagic;
  }

  throw new Error(
    "Could not detect file format automatically. Set format explicitly to one of: pdf, docx, xlsx, csv, html.",
  );
}

export async function loadInputBytes(
  storageClient: StorageClient,
  input: Pick<FileExtractInput, "bucket" | "file_path" | "file_id" | "base64">,
  limits: FileExtractLimits,
): Promise<LoadedFile> {
  if (input.base64?.trim()) {
    const bytes = decodeBase64Content(input.base64);
    applyLimit(limits, {
      limit: "input_size",
      observed: bytes.byteLength,
      allowed: limits.maxInputBytes,
      context: { source: "base64" },
    });
    return { bytes };
  }

  if (!input.file_id && !input.file_path?.trim()) {
    throw new Error("Provide file_path, file_id, or base64.");
  }

  let name = input.file_path?.trim();
  let objectInfo: { name?: string; mime_type?: string; metadata?: Record<string, unknown> } | null = null;

  if (input.file_id && !name) {
    objectInfo = await storageClient.getObjectInfo(input.bucket, input.file_id);
    name = objectInfo?.name;
  }

  if (!name) {
    throw new Error("Could not determine the file path.");
  }

  if (!objectInfo) {
    try {
      objectInfo = await storageClient.getObjectInfo(input.bucket, name);
    } catch {
      // Proceed with download only.
    }
  }

  // Primero el tamaño que declara storage: rechazar aquí evita descargarse el
  // fichero entero sólo para descubrir que no cabía.
  const declaredSize = Number((objectInfo as { size?: unknown } | null)?.size);
  if (Number.isFinite(declaredSize) && declaredSize > 0) {
    applyLimit(limits, {
      limit: "input_size",
      observed: declaredSize,
      allowed: limits.maxInputBytes,
      context: { source: "storage_metadata", filename: name },
    });
  }

  const signResult = await storageClient.signDownload(input.bucket, name, 5, false) as {
    signed_url?: string;
  };
  if (!signResult?.signed_url) {
    throw new Error(`Could not sign download for '${name}'.`);
  }

  // El deadline SÓLO corta en enforce. Hoy esta descarga no tiene límite de
  // tiempo, así que abortarla en shadow rompería la única promesa del modo:
  // que no cambia nada. En shadow se mide y se registra lo que habría cortado.
  const downloadStartedAt = Date.now();
  const response = await fetch(
    signResult.signed_url,
    limits.mode === "enforce"
      ? { signal: AbortSignal.timeout(limits.downloadTimeoutMs) }
      : {},
  );
  if (!response.ok) {
    throw new Error(`Failed to read file from storage (${response.status}).`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());

  applyLimit(limits, {
    limit: "download_deadline",
    observed: Date.now() - downloadStartedAt,
    allowed: limits.downloadTimeoutMs,
    context: { source: "storage_download", filename: name },
  });

  // Y otra vez con los bytes en la mano: la metadata de storage la escribe quien
  // sube el fichero, así que declarar poco y traer mucho es gratis.
  applyLimit(limits, {
    limit: "input_size",
    observed: bytes.byteLength,
    allowed: limits.maxInputBytes,
    context: { source: "downloaded", filename: name },
  });
  const metadata = objectInfo?.metadata as { original_filename?: string } | undefined;
  const filename = metadata?.original_filename || path.basename(objectInfo?.name || name);
  const mimeType = objectInfo?.mime_type || response.headers.get("content-type") || undefined;

  return { bytes, filename, mimeType };
}

/**
 * Comprobaciones previas a entregarle un contenedor ZIP al parser (xlsx/docx).
 *
 * SheetJS y mammoth hacen el inflate por dentro y no admiten un techo desde
 * fuera, así que lo que se puede acotar es lo de antes: cuánto pesa el
 * contenedor, cuántas entradas declara y cuánto dice que ocupan descomprimidas.
 * Un ZIP que no se deja leer se trata como no verificable y se cierra la puerta;
 * nunca se le da un "adelante" silencioso.
 */
export function assertArchiveWithinLimits(
  file: LoadedFile,
  format: ResolvedFormat,
  limits: FileExtractLimits,
): void {
  if (format !== "xlsx" && format !== "docx") return;
  // XLS binario antiguo no es un ZIP: no hay directorio central que mirar y su
  // techo es el tope de entrada general.
  if (!looksLikeZip(file.bytes)) return;

  const context = { format, filename: file.filename };

  applyLimit(limits, {
    limit: "archive_input_size",
    observed: file.bytes.byteLength,
    allowed: limits.maxArchiveInputBytes,
    detail: "ZIP containers are parsed in-process and expand several times in memory.",
    context,
  });

  const inspection = inspectZip(file.bytes);
  if (!inspection) return;

  if (inspection.unverifiable) {
    applyLimit(limits, {
      limit: "archive_unverifiable",
      observed: file.bytes.byteLength,
      allowed: 0,
      context,
    });
    return;
  }

  applyLimit(limits, {
    limit: "archive_entries",
    observed: inspection.entries,
    allowed: limits.maxArchiveEntries,
    context,
  });

  applyLimit(limits, {
    limit: "archive_output_size",
    observed: inspection.declaredUncompressedBytes,
    allowed: limits.maxDecompressedBytes,
    detail: "Declared uncompressed size of the archive entries.",
    context,
  });
}

/**
 * Abre el sobre antes de decidir qué hay dentro.
 *
 * Un `.csv.gz` es un CSV: la compresión es transporte, no formato. Se quita
 * aquí para que la detección por extensión, mime y magic bytes vea el fichero
 * real, y para que un `format` explícito siga significando lo de dentro.
 */
export function unwrapCompressedFile(file: LoadedFile, limits: FileExtractLimits): LoadedFile {
  const unwrapped = unwrapGzip(file.bytes, limits);
  if (!unwrapped.compression) return file;

  const mimeType = file.mimeType && ENVELOPE_MIME_TYPES.has(file.mimeType.split(";")[0].trim().toLowerCase())
    ? undefined
    : file.mimeType;

  return {
    bytes: unwrapped.bytes,
    filename: stripGzipExtension(file.filename),
    mimeType,
    compression: unwrapped.compression,
  };
}

export function truncateText(text: string, maxChars?: number): string {
  if (!maxChars || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

export function buildExtractResult(
  format: ResolvedFormat,
  file: LoadedFile,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    status: "completed",
    format,
    filename: file.filename,
    mime_type: file.mimeType,
    size: file.bytes.byteLength,
    ...(file.compression ? { compression: file.compression } : {}),
    ...payload,
  };
}
