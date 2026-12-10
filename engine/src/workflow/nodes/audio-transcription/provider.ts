import { getSettings } from "../../../core/config";
import { logger } from "../../../core/logger";
import { appendFileToForm, type LoadedAudio } from "../_shared/audio-input";

export const OPENAI_TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions";
export const MANAGED_TRANSCRIPTION_PROVIDER = "openai";

export const ALLOWED_AUDIO_MIME = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/mpga",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/opus",
]);

export const MIN_AUDIO_BYTES = 1024;

const MIME_TO_SUFFIX: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mpga": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/opus": "opus",
};

export class TranscriptionProviderError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = "TranscriptionProviderError";
    this.statusCode = statusCode;
  }
}

export function normalizeAudioMime(contentType: string | null | undefined): string {
  if (!contentType) return "";
  return contentType.split(";", 1)[0].trim().toLowerCase();
}

export interface TranscriptionUsage {
  seconds?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface TranscriptionResult {
  text: string;
  languageCode?: string | null;
  durationSeconds?: number | null;
  provider: string;
  modelId: string;
  providerRequestId?: string;
  usage: TranscriptionUsage;
}

function buildSignal(timeoutMs: number, abortSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal;
}

function parseUsage(raw: any): TranscriptionUsage {
  const usage = raw?.usage || {};
  if (usage?.type === "duration" || typeof usage?.seconds === "number") {
    return { seconds: Number(usage.seconds) };
  }
  const inputTokens = Number(usage?.input_tokens);
  const outputTokens = Number(usage?.output_tokens);
  const totalTokens = Number(usage?.total_tokens);
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : undefined,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : undefined,
    totalTokens: Number.isFinite(totalTokens) ? totalTokens : undefined,
    seconds: typeof usage?.seconds === "number" ? Number(usage.seconds) : undefined,
  };
}

export function estimateTranscriptionCostUsd(usage: TranscriptionUsage): number {
  const settings = getSettings();
  if (usage.seconds != null && Number.isFinite(usage.seconds) && usage.seconds > 0) {
    return Math.max(0, (usage.seconds / 60) * settings.TRANSCRIPTION_USD_PER_MINUTE);
  }
  const input = Math.max(0, usage.inputTokens || 0);
  const output = Math.max(0, usage.outputTokens || 0);
  if (input > 0 || output > 0) {
    return (
      (input / 1_000_000) * settings.TRANSCRIPTION_INPUT_USD_PER_MILLION +
      (output / 1_000_000) * settings.TRANSCRIPTION_OUTPUT_USD_PER_MILLION
    );
  }
  return 0;
}

/** Rough preflight estimate from byte size (assume ~1 MB/min compressed audio). */
export function estimateCostUsdFromBytes(byteLength: number): number {
  const settings = getSettings();
  const estimatedMinutes = Math.max(byteLength / (1024 * 1024), 1 / 60);
  return estimatedMinutes * settings.TRANSCRIPTION_USD_PER_MINUTE;
}

export async function transcribeAudioManaged(
  audio: LoadedAudio,
  options: {
    language?: string | null;
    abortSignal?: AbortSignal;
  } = {},
): Promise<TranscriptionResult> {
  const settings = getSettings();
  const provider = (settings.TRANSCRIPTION_PROVIDER || "openai").trim().toLowerCase();
  if (provider !== "openai") {
    throw new TranscriptionProviderError(
      `Proveedor de transcripción no soportado: ${provider}`,
      500,
    );
  }

  const mime = normalizeAudioMime(audio.mimeType);
  if (!ALLOWED_AUDIO_MIME.has(mime)) {
    throw new TranscriptionProviderError(
      `Formato de audio no soportado: ${mime || "desconocido"}`,
      415,
    );
  }
  if (audio.bytes.byteLength > settings.TRANSCRIPTION_MAX_BYTES) {
    throw new TranscriptionProviderError("El audio es demasiado largo.", 413);
  }
  if (audio.bytes.byteLength < MIN_AUDIO_BYTES) {
    throw new TranscriptionProviderError("El audio está vacío o es demasiado corto.", 422);
  }

  const apiKey = (settings.OPENAI_API_KEY || "").trim();
  if (!apiKey) {
    logger.error("[AudioTranscription] OPENAI_API_KEY is not configured");
    throw new TranscriptionProviderError("La transcripción no está configurada.", 503);
  }

  const modelId = (settings.TRANSCRIPTION_MODEL || "gpt-4o-mini-transcribe").trim();
  const suffix = MIME_TO_SUFFIX[mime] || "webm";
  const filename = audio.filename?.includes(".")
    ? audio.filename
    : `audio.${suffix}`;

  const form = new FormData();
  appendFileToForm(form, "file", { ...audio, filename, mimeType: mime });
  form.append("model", modelId);
  form.append("response_format", "json");
  const language = options.language?.trim().slice(0, 2).toLowerCase();
  if (language) form.append("language", language);

  let response: Response;
  try {
    response = await fetch(OPENAI_TRANSCRIPTIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: buildSignal(settings.TRANSCRIPTION_TIMEOUT_MS, options.abortSignal),
    });
  } catch (error: any) {
    if (error?.name === "AbortError" || /abort|timeout/i.test(String(error?.message || ""))) {
      throw new TranscriptionProviderError("La transcripción tardó demasiado o fue cancelada.", 504);
    }
    logger.warn(`[AudioTranscription] transport error: ${error?.message || String(error)}`);
    throw new TranscriptionProviderError("No se pudo contactar con el servicio de transcripción.");
  }

  const requestId = response.headers.get("x-request-id") || undefined;
  const rawText = await response.text();
  if (!response.ok) {
    logger.warn(
      `[AudioTranscription] provider status=${response.status} request_id=${requestId || "unknown"}`,
    );
    throw new TranscriptionProviderError("El servicio de transcripción falló.", response.status >= 400 ? response.status : 502);
  }

  let payload: any;
  try {
    payload = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new TranscriptionProviderError("Respuesta inválida del servicio de transcripción.");
  }

  const text = String(payload?.text || "").trim();
  const usage = parseUsage(payload);
  const durationSeconds =
    usage.seconds != null && Number.isFinite(usage.seconds)
      ? usage.seconds
      : typeof payload?.duration === "number"
        ? payload.duration
        : null;

  return {
    text,
    languageCode: payload?.language || language || null,
    durationSeconds,
    provider: MANAGED_TRANSCRIPTION_PROVIDER,
    modelId,
    providerRequestId: requestId,
    usage: {
      ...usage,
      seconds: durationSeconds ?? usage.seconds,
    },
  };
}
