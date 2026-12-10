import path from "path";
import { StorageClient } from "../../../core/storage";

/** Hard cap to keep worker memory bounded (input + output). */
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB
export const STORAGE_DOWNLOAD_TIMEOUT_MS = 60_000;

export interface LoadedAudio {
  bytes: Buffer;
  filename: string;
  mimeType: string;
}

export function assertAudioSize(
  bytes: Uint8Array | Buffer,
  label = "Audio",
  maxBytes = MAX_AUDIO_BYTES,
): void {
  if (bytes.byteLength <= 0) {
    throw new Error(`${label} is empty.`);
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `${label} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit ` +
        `(${bytes.byteLength} bytes). Split into smaller chunks.`,
    );
  }
}

export function estimateBase64DecodedBytes(b64: string): number {
  const cleaned = b64.replace(/\s/g, "");
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

export function extensionFromMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/ogg":
      return "ogg";
    case "audio/webm":
      return "webm";
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
      return "m4a";
    case "audio/flac":
      return "flac";
    case "audio/opus":
      return "opus";
    case "audio/aac":
      return "aac";
    default:
      return "bin";
  }
}

export function guessMimeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".ogg":
      return "audio/ogg";
    case ".webm":
      return "audio/webm";
    case ".m4a":
    case ".mp4":
      return "audio/mp4";
    case ".flac":
      return "audio/flac";
    case ".opus":
      return "audio/opus";
    case ".aac":
      return "audio/aac";
    case ".aiff":
    case ".aif":
      return "audio/aiff";
    default:
      return "application/octet-stream";
  }
}

export function decodeBase64Audio(
  raw: string,
  maxBytes = MAX_AUDIO_BYTES,
): { bytes: Buffer; mimeType?: string } {
  const trimmed = raw.trim();
  const dataUrlMatch = trimmed.match(/^data:([^;]+);base64,(.+)$/s);
  const mimeType = dataUrlMatch?.[1]?.trim() || undefined;
  const b64 = dataUrlMatch ? dataUrlMatch[2] : trimmed.replace(/^base64,/, "");

  const estimated = estimateBase64DecodedBytes(b64);
  if (estimated > maxBytes) {
    throw new Error(
      `Input audio exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit ` +
        `(~${estimated} bytes). Split into smaller chunks.`,
    );
  }

  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length) throw new Error("Could not decode base64 audio.");
  assertAudioSize(bytes, "Input audio", maxBytes);
  return { bytes, mimeType };
}

function buildSignal(timeoutMs: number, abortSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal;
}

/** Read a Response body with Content-Length precheck and a hard byte ceiling. */
export async function readResponseBytes(
  response: Response,
  label = "Audio",
  maxBytes = MAX_AUDIO_BYTES,
): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(
      `${label} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit ` +
        `(Content-Length ${contentLength}). Split into smaller chunks.`,
    );
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    assertAudioSize(bytes, label, maxBytes);
    return bytes;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new Error(
        `${label} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit ` +
          `(>${maxBytes} bytes). Split into smaller chunks.`,
      );
    }
    chunks.push(value);
  }

  if (total <= 0) throw new Error(`${label} is empty.`);
  return Buffer.concat(chunks);
}

export async function loadAudioInput(
  storageClient: StorageClient,
  input: {
    bucket?: string;
    file_path?: string;
    file_id?: string;
    base64?: string;
    filename?: string;
  },
  options: {
    abortSignal?: AbortSignal;
    timeoutMs?: number;
    maxBytes?: number;
  } = {},
): Promise<LoadedAudio> {
  const maxBytes = options.maxBytes ?? MAX_AUDIO_BYTES;

  if (input.base64?.trim()) {
    const decoded = decodeBase64Audio(input.base64, maxBytes);
    const mimeType = decoded.mimeType || guessMimeFromFilename(input.filename || "audio.mp3");
    const fallbackName = `audio.${extensionFromMime(mimeType)}`;
    const filename = (input.filename || fallbackName).trim() || fallbackName;
    return {
      bytes: decoded.bytes,
      filename,
      mimeType: decoded.mimeType || guessMimeFromFilename(filename),
    };
  }

  const bucket = (input.bucket || "dypai-storage").trim() || "dypai-storage";
  if (!input.file_id && !input.file_path?.trim()) {
    throw new Error("Provide file_path, file_id, or base64 for the audio input.");
  }

  let name = input.file_path?.trim();
  let objectInfo: { name?: string; mime_type?: string; size?: number; metadata?: Record<string, unknown> } | null =
    null;

  if (input.file_id && !name) {
    objectInfo = await storageClient.getObjectInfo(bucket, input.file_id);
    name = objectInfo?.name;
  }

  if (!name) {
    throw new Error("Could not determine the audio file path.");
  }

  if (!objectInfo) {
    try {
      objectInfo = await storageClient.getObjectInfo(bucket, name);
    } catch {
      // Proceed with download only.
    }
  }

  if (typeof objectInfo?.size === "number" && objectInfo.size > maxBytes) {
    throw new Error(
      `Input audio exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit ` +
        `(${objectInfo.size} bytes). Split into smaller chunks.`,
    );
  }

  const signResult = (await storageClient.signDownload(bucket, name, 5, false)) as {
    signed_url?: string;
  };
  if (!signResult?.signed_url) {
    throw new Error(`Could not sign download for '${name}'.`);
  }

  const response = await fetch(signResult.signed_url, {
    signal: buildSignal(options.timeoutMs ?? STORAGE_DOWNLOAD_TIMEOUT_MS, options.abortSignal),
  });
  if (!response.ok) {
    throw new Error(`Failed to read audio from storage (${response.status}).`);
  }

  const bytes = await readResponseBytes(response, "Input audio", maxBytes);

  const metadata = objectInfo?.metadata as { original_filename?: string } | undefined;
  const filename =
    input.filename?.trim() ||
    metadata?.original_filename ||
    path.basename(objectInfo?.name || name) ||
    "audio.mp3";
  const mimeType =
    objectInfo?.mime_type ||
    response.headers.get("content-type") ||
    guessMimeFromFilename(filename);

  return { bytes, filename, mimeType };
}

export function appendFileToForm(
  form: FormData,
  fieldName: string,
  audio: LoadedAudio,
): void {
  const blob = new Blob([new Uint8Array(audio.bytes)], { type: audio.mimeType });
  form.append(fieldName, blob, audio.filename);
}

export function parseLooseBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
    if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  }
  return undefined;
}

export function clampUnit(value: number, field: string): number {
  if (value < 0 || value > 1) {
    throw new Error(`${field} must be between 0 and 1.`);
  }
  return value;
}

/** Parse paths: JSON array string, comma-separated, or single path. */
export function parseSamplePaths(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
    } catch {
      // fall through to comma split
    }
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
