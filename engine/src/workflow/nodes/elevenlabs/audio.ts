/**
 * ElevenLabs-specific audio helpers (TTS formats, model char limits, clone caps).
 * Generic Storage/base64 loading lives in `_shared/audio-input`.
 */

export {
  MAX_AUDIO_BYTES,
  STORAGE_DOWNLOAD_TIMEOUT_MS,
  assertAudioSize,
  estimateBase64DecodedBytes,
  decodeBase64Audio,
  readResponseBytes,
  loadAudioInput,
  appendFileToForm,
  parseLooseBoolean,
  clampUnit,
  parseSamplePaths,
  type LoadedAudio,
} from "../_shared/audio-input";

import { MAX_AUDIO_BYTES } from "../_shared/audio-input";

/** Aggregate cap for all IVC samples in one create_voice_clone call. */
export const MAX_CLONE_TOTAL_BYTES = MAX_AUDIO_BYTES;

export const DEFAULT_OUTPUT_FORMAT = "mp3_44100_128";
export const DEFAULT_TTS_MODEL = "eleven_multilingual_v2";
export const DEFAULT_STS_MODEL = "eleven_multilingual_sts_v2";
export const DEFAULT_STT_MODEL = "scribe_v2";

export const TTS_MODEL_CHAR_LIMITS: Record<string, number> = {
  eleven_v3: 5_000,
  eleven_multilingual_v2: 10_000,
  eleven_turbo_v2: 30_000,
  eleven_turbo_v2_5: 40_000,
  eleven_flash_v2: 30_000,
  eleven_flash_v2_5: 40_000,
};

export interface OutputFormatInfo {
  format: string;
  extension: string;
  mimeType: string;
}

const OUTPUT_FORMATS: Record<string, Omit<OutputFormatInfo, "format">> = {
  mp3_22050_32: { extension: "mp3", mimeType: "audio/mpeg" },
  mp3_24000_48: { extension: "mp3", mimeType: "audio/mpeg" },
  mp3_44100_32: { extension: "mp3", mimeType: "audio/mpeg" },
  mp3_44100_64: { extension: "mp3", mimeType: "audio/mpeg" },
  mp3_44100_96: { extension: "mp3", mimeType: "audio/mpeg" },
  mp3_44100_128: { extension: "mp3", mimeType: "audio/mpeg" },
  mp3_44100_192: { extension: "mp3", mimeType: "audio/mpeg" },
  pcm_8000: { extension: "pcm", mimeType: "audio/L16" },
  pcm_16000: { extension: "pcm", mimeType: "audio/L16" },
  pcm_22050: { extension: "pcm", mimeType: "audio/L16" },
  pcm_24000: { extension: "pcm", mimeType: "audio/L16" },
  pcm_32000: { extension: "pcm", mimeType: "audio/L16" },
  pcm_44100: { extension: "pcm", mimeType: "audio/L16" },
  pcm_48000: { extension: "pcm", mimeType: "audio/L16" },
  wav_8000: { extension: "wav", mimeType: "audio/wav" },
  wav_16000: { extension: "wav", mimeType: "audio/wav" },
  wav_22050: { extension: "wav", mimeType: "audio/wav" },
  wav_24000: { extension: "wav", mimeType: "audio/wav" },
  wav_32000: { extension: "wav", mimeType: "audio/wav" },
  wav_44100: { extension: "wav", mimeType: "audio/wav" },
  wav_48000: { extension: "wav", mimeType: "audio/wav" },
  ulaw_8000: { extension: "ulaw", mimeType: "audio/basic" },
  alaw_8000: { extension: "alaw", mimeType: "audio/PCMA" },
  opus_48000_32: { extension: "opus", mimeType: "audio/opus" },
  opus_48000_64: { extension: "opus", mimeType: "audio/opus" },
  opus_48000_96: { extension: "opus", mimeType: "audio/opus" },
  opus_48000_128: { extension: "opus", mimeType: "audio/opus" },
  opus_48000_192: { extension: "opus", mimeType: "audio/opus" },
};

export const OUTPUT_FORMAT_OPTIONS = Object.keys(OUTPUT_FORMATS).map((value) => ({
  name: value,
  value,
}));

export function resolveOutputFormat(raw?: string): OutputFormatInfo {
  const format = (raw || DEFAULT_OUTPUT_FORMAT).trim() || DEFAULT_OUTPUT_FORMAT;
  const info = OUTPUT_FORMATS[format];
  if (!info) {
    throw new Error(
      `Unsupported output_format '${format}'. Use one of: ${Object.keys(OUTPUT_FORMATS).join(", ")}.`,
    );
  }
  return { format, ...info };
}

export function maxCharsForModel(modelId: string): number {
  return TTS_MODEL_CHAR_LIMITS[modelId] ?? TTS_MODEL_CHAR_LIMITS[DEFAULT_TTS_MODEL] ?? 10_000;
}
