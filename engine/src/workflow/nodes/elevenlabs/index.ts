import { defineNode, type NodeExecutionContext, type NodeValidationIssue } from "../types";
import { ElevenLabsCredentials } from "./credentials";
import {
  appendFileToForm,
  clampUnit,
  DEFAULT_OUTPUT_FORMAT,
  DEFAULT_STT_MODEL,
  DEFAULT_STS_MODEL,
  DEFAULT_TTS_MODEL,
  loadAudioInput,
  maxCharsForModel,
  MAX_CLONE_TOTAL_BYTES,
  OUTPUT_FORMAT_OPTIONS,
  parseLooseBoolean,
  parseSamplePaths,
  resolveOutputFormat,
  type LoadedAudio,
} from "./audio";
import {
  elevenLabsBinary,
  elevenLabsJson,
  elevenLabsMultipartBinary,
  elevenLabsMultipartJson,
  providerExtras,
} from "./api";
import {
  DEFAULT_BUCKET,
  DEFAULT_PREFIX,
  resolveBucket,
  uploadGeneratedAudio,
} from "./storage";

export { ElevenLabsCredentials };

const OPERATIONS = [
  "text_to_speech",
  "speech_to_text",
  "speech_to_speech",
  "list_voices",
  "get_voice",
  "create_voice_clone",
  "delete_voice",
] as const;

type Operation = (typeof OPERATIONS)[number];

function isPlaceholder(value: unknown): boolean {
  return typeof value === "string" && value.includes("${");
}

function requireApiKey(ctx: NodeExecutionContext): string {
  const apiKey = ctx.credentials?.apiKey;
  if (!apiKey || typeof apiKey !== "string") {
    throw new Error("ElevenLabs API key is required. Configure an ElevenLabs credential.");
  }
  return apiKey;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function buildVoiceSettings(input: Record<string, any>): Record<string, unknown> | undefined {
  const settings: Record<string, unknown> = {};
  const stability = asOptionalNumber(input.stability);
  const similarity = asOptionalNumber(input.similarity_boost);
  const style = asOptionalNumber(input.style);
  if (stability !== undefined) settings.stability = clampUnit(stability, "stability");
  if (similarity !== undefined) settings.similarity_boost = clampUnit(similarity, "similarity_boost");
  if (style !== undefined) settings.style = clampUnit(style, "style");
  const speakerBoost = parseLooseBoolean(input.use_speaker_boost);
  if (speakerBoost !== undefined) settings.use_speaker_boost = speakerBoost;
  return Object.keys(settings).length ? settings : undefined;
}

export const ElevenLabsNode = defineNode({
  type: "elevenlabs",
  displayName: "ElevenLabs",
  description:
    "Text-to-speech, speech-to-text, voice changer and voice management via your ElevenLabs API key. Generated audio is saved to DYPAI Storage.",
  logo_url: "https://static.dypai.es/icons/elevenlabs.svg",
  color: "#000000",
  version: "0.1.0",
  category: "AI",
  callableByAgent: true,

  credentials: { type: "elevenlabs", required: true },

  parameters: [
    {
      name: "credential_id",
      displayName: "ElevenLabs Credentials",
      type: "credentialsSelect",
      credentialType: "elevenlabs",
      required: true,
      description: "Select your ElevenLabs API key credential.",
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "text_to_speech",
      options: [
        { name: "Text to Speech", value: "text_to_speech", description: "Convert text to speech audio." },
        { name: "Speech to Text", value: "speech_to_text", description: "Transcribe audio to text." },
        { name: "Speech to Speech", value: "speech_to_speech", description: "Transform audio into another voice." },
        { name: "List Voices", value: "list_voices", description: "List voices available for this API key." },
        { name: "Get Voice", value: "get_voice", description: "Get details for a single voice." },
        { name: "Create Voice Clone", value: "create_voice_clone", description: "Create an instant voice clone from audio samples." },
        { name: "Delete Voice", value: "delete_voice", description: "Permanently delete a voice." },
      ],
      visibility: "both",
    },

    // ── Shared voice / TTS / STS ──
    {
      name: "voice_id",
      displayName: "Voice ID",
      type: "string",
      required: true,
      description: "ElevenLabs voice_id. Use List Voices to discover IDs for your account.",
      placeholder: "21m00Tcm4TlvDq8ikWAM",
      displayOptions: {
        show: { operation: ["text_to_speech", "speech_to_speech", "get_voice", "delete_voice"] },
      },
      visibility: "both",
    },
    {
      name: "text",
      displayName: "Text",
      type: "string",
      required: true,
      description: "Text to synthesize.",
      typeOptions: { widget: "prompt_editor", rows: 4 },
      displayOptions: { show: { operation: ["text_to_speech"] } },
      visibility: "both",
    },
    {
      name: "model_id",
      displayName: "Model",
      type: "options",
      default: DEFAULT_TTS_MODEL,
      options: [
        { name: "Multilingual v2 (quality)", value: "eleven_multilingual_v2" },
        { name: "Flash v2.5 (low latency)", value: "eleven_flash_v2_5" },
        { name: "Flash v2", value: "eleven_flash_v2" },
        { name: "Turbo v2.5 (deprecated — prefer Flash v2.5)", value: "eleven_turbo_v2_5" },
        { name: "Turbo v2 (deprecated — prefer Flash v2)", value: "eleven_turbo_v2" },
        { name: "Eleven v3 (expressive)", value: "eleven_v3" },
      ],
      displayOptions: { show: { operation: ["text_to_speech"] } },
      visibility: "both",
    },
    {
      name: "sts_model_id",
      displayName: "Model",
      type: "options",
      default: DEFAULT_STS_MODEL,
      options: [
        { name: "Multilingual STS v2", value: "eleven_multilingual_sts_v2" },
        { name: "English STS v2", value: "eleven_english_sts_v2" },
      ],
      displayOptions: { show: { operation: ["speech_to_speech"] } },
      visibility: "both",
    },
    {
      name: "stt_model_id",
      displayName: "Model",
      type: "options",
      default: DEFAULT_STT_MODEL,
      options: [
        { name: "Scribe v2", value: "scribe_v2" },
        { name: "Scribe v1 (deprecated)", value: "scribe_v1" },
      ],
      displayOptions: { show: { operation: ["speech_to_text"] } },
      visibility: "both",
    },
    {
      name: "language_code",
      displayName: "Language Code",
      type: "string",
      required: false,
      description: "Optional ISO language code (e.g. es, en, fr).",
      placeholder: "es",
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_text"] } },
      visibility: "both",
    },
    {
      name: "output_format",
      displayName: "Output Format",
      type: "options",
      default: DEFAULT_OUTPUT_FORMAT,
      options: OUTPUT_FORMAT_OPTIONS,
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_speech"] } },
      visibility: "both",
    },
    {
      name: "stability",
      displayName: "Stability",
      type: "number",
      required: false,
      description: "Voice stability (0–1).",
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_speech"] } },
      visibility: "user",
    },
    {
      name: "similarity_boost",
      displayName: "Similarity Boost",
      type: "number",
      required: false,
      description: "How closely to match the original voice (0–1).",
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_speech"] } },
      visibility: "user",
    },
    {
      name: "style",
      displayName: "Style",
      type: "number",
      required: false,
      description: "Style exaggeration (0–1).",
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_speech"] } },
      visibility: "user",
    },
    {
      name: "use_speaker_boost",
      displayName: "Speaker Boost",
      type: "boolean",
      required: false,
      default: true,
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_speech"] } },
      visibility: "user",
    },

    // ── Audio input (STT / STS / clone) ──
    {
      name: "bucket",
      displayName: "Bucket",
      type: "string",
      default: DEFAULT_BUCKET,
      description: "Storage bucket for input and/or generated audio.",
      displayOptions: {
        show: {
          operation: [
            "text_to_speech",
            "speech_to_text",
            "speech_to_speech",
            "create_voice_clone",
          ],
        },
      },
      visibility: "user",
    },
    {
      name: "file_path",
      displayName: "File Path",
      type: "string",
      required: false,
      description: "Storage path of the input audio. Omit when using file_id or base64.",
      typeOptions: {
        widget: "file_picker",
        allowedExtensions: [
          ".mp3", ".wav", ".ogg", ".m4a", ".webm", ".flac", ".opus", ".aac", ".aiff",
          ".mp4", ".mov", ".mkv", ".avi",
        ],
      },
      displayOptions: { show: { operation: ["speech_to_text", "speech_to_speech"] } },
      visibility: "both",
    },
    {
      name: "file_id",
      displayName: "File ID",
      type: "string",
      required: false,
      description: "Storage object id of the input audio.",
      displayOptions: { show: { operation: ["speech_to_text", "speech_to_speech"] } },
      visibility: "both",
    },
    {
      name: "base64",
      displayName: "Base64 Audio",
      type: "string",
      required: false,
      description: "Raw or data-URL base64 audio. Prefer file_path/file_id for large files.",
      displayOptions: { show: { operation: ["speech_to_text", "speech_to_speech"] } },
      visibility: "agent",
    },
    {
      name: "diarize",
      displayName: "Diarize Speakers",
      type: "boolean",
      required: false,
      default: false,
      displayOptions: { show: { operation: ["speech_to_text"] } },
      visibility: "both",
    },
    {
      name: "num_speakers",
      displayName: "Number of Speakers",
      type: "number",
      required: false,
      description: "Optional speaker count hint (1–32) when diarization is enabled.",
      displayOptions: { show: { operation: ["speech_to_text"] } },
      visibility: "user",
    },
    {
      name: "timestamps_granularity",
      displayName: "Timestamps",
      type: "options",
      default: "word",
      options: [
        { name: "None", value: "none" },
        { name: "Word", value: "word" },
        { name: "Character", value: "character" },
      ],
      displayOptions: { show: { operation: ["speech_to_text"] } },
      visibility: "user",
    },

    // ── Voices ──
    {
      name: "page_size",
      displayName: "Page Size",
      type: "number",
      default: 20,
      description: "Voices per page (1–100).",
      displayOptions: { show: { operation: ["list_voices"] } },
      visibility: "user",
    },
    {
      name: "next_page_token",
      displayName: "Next Page Token",
      type: "string",
      required: false,
      description: "Pagination token from a previous List Voices response.",
      displayOptions: { show: { operation: ["list_voices"] } },
      visibility: "both",
    },
    {
      name: "search",
      displayName: "Search",
      type: "string",
      required: false,
      description: "Optional search query for voice names.",
      displayOptions: { show: { operation: ["list_voices"] } },
      visibility: "both",
    },
    {
      name: "voice_name",
      displayName: "Voice Name",
      type: "string",
      required: true,
      description: "Name for the new cloned voice.",
      displayOptions: { show: { operation: ["create_voice_clone"] } },
      visibility: "both",
    },
    {
      name: "voice_description",
      displayName: "Description",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_voice_clone"] } },
      visibility: "user",
    },
    {
      name: "sample_file_paths",
      displayName: "Sample File Paths",
      type: "string",
      required: false,
      description:
        "One or more storage paths for clone samples (comma-separated or JSON array). Prefer 1–2 minutes of clean single-speaker audio.",
      displayOptions: { show: { operation: ["create_voice_clone"] } },
      visibility: "both",
    },
    {
      name: "sample_file_ids",
      displayName: "Sample File IDs",
      type: "string",
      required: false,
      description: "One or more storage file IDs (comma-separated or JSON array).",
      displayOptions: { show: { operation: ["create_voice_clone"] } },
      visibility: "both",
    },
    {
      name: "sample_base64",
      displayName: "Sample Base64",
      type: "string",
      required: false,
      description: "Single base64 sample when not using storage paths.",
      displayOptions: { show: { operation: ["create_voice_clone"] } },
      visibility: "agent",
    },
    {
      name: "labels",
      displayName: "Labels (JSON)",
      type: "string",
      required: false,
      description: 'Optional voice labels JSON, e.g. {"language":"es","accent":"spain","gender":"female"}.',
      placeholder: '{"language":"es","gender":"female"}',
      displayOptions: { show: { operation: ["create_voice_clone"] } },
      visibility: "user",
    },
    {
      name: "remove_background_noise",
      displayName: "Remove Background Noise",
      type: "boolean",
      required: false,
      default: false,
      displayOptions: { show: { operation: ["create_voice_clone", "speech_to_speech"] } },
      visibility: "user",
    },
    {
      name: "confirm",
      displayName: "Confirm Delete",
      type: "boolean",
      required: true,
      default: false,
      description: "Must be true to permanently delete a voice.",
      displayOptions: { show: { operation: ["delete_voice"] } },
      visibility: "both",
    },

    // ── Storage destination for generated audio ──
    {
      name: "prefix",
      displayName: "Storage Prefix",
      type: "string",
      default: DEFAULT_PREFIX,
      description: "Folder prefix inside the bucket for generated audio.",
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_speech"] } },
      visibility: "user",
    },
    {
      name: "expires_minutes",
      displayName: "Signed URL Expiry (minutes)",
      type: "number",
      default: 1440,
      displayOptions: { show: { operation: ["text_to_speech", "speech_to_speech"] } },
      visibility: "user",
    },
  ],

  output_schema: {
    type: "object",
    additionalProperties: true,
    properties: {
      status: { type: "string" },
      url: { type: "string" },
      file_id: { type: "string" },
      file_path: { type: "string" },
      storage_path: { type: "string" },
      bucket: { type: "string" },
      bucket_id: { type: "string" },
      mime_type: { type: "string" },
      size_bytes: { type: "number" },
      output_format: { type: "string" },
      expires_in_minutes: { type: "number" },
      voice_id: { type: "string" },
      model_id: { type: "string" },
      provider_request_id: { type: "string" },
      provider_trace_id: { type: "string" },
      character_cost: { type: "number" },
      current_concurrent_requests: { type: "number" },
      maximum_concurrent_requests: { type: "number" },
      text: { type: "string" },
      language_code: { type: "string" },
      words: { type: "array" },
      voices: { type: "array" },
      has_more: { type: "boolean" },
      next_page_token: { type: "string" },
      total_count: { type: "number" },
      page_count: { type: "number" },
      voice: { type: "object", additionalProperties: true },
      name: { type: "string" },
      category: { type: "string" },
      description: { type: "string" },
      labels: { type: "object", additionalProperties: true },
      preview_url: { type: "string" },
      requires_verification: { type: "boolean" },
      ok: { type: "boolean" },
    },
  },

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const operation = params.operation as Operation | undefined;

    if (!operation || !OPERATIONS.includes(operation as Operation)) {
      issues.push({
        error: "invalid_operation",
        detail: `Unknown operation '${operation ?? ""}'. Expected one of: ${OPERATIONS.join(", ")}.`,
      });
      return issues;
    }

    const needVoiceId =
      operation === "text_to_speech" ||
      operation === "speech_to_speech" ||
      operation === "get_voice" ||
      operation === "delete_voice";

    if (needVoiceId && !params.voice_id?.toString().trim() && !isPlaceholder(params.voice_id)) {
      issues.push({ error: "parameter_missing", detail: "voice_id is required for this operation." });
    }

    if (operation === "text_to_speech") {
      if (!params.text?.toString().trim() && !isPlaceholder(params.text)) {
        issues.push({ error: "parameter_missing", detail: "text is required for text_to_speech." });
      }
    }

    if (operation === "speech_to_text" || operation === "speech_to_speech") {
      const hasSource =
        Boolean(params.file_path?.toString().trim()) ||
        Boolean(params.file_id?.toString().trim()) ||
        Boolean(params.base64?.toString().trim()) ||
        isPlaceholder(params.file_path) ||
        isPlaceholder(params.file_id) ||
        isPlaceholder(params.base64);
      if (!hasSource) {
        issues.push({
          error: "parameter_missing",
          detail: "Provide file_path, file_id, or base64 for the audio input.",
        });
      }
    }

    if (operation === "create_voice_clone") {
      if (!params.voice_name?.toString().trim() && !isPlaceholder(params.voice_name)) {
        issues.push({ error: "parameter_missing", detail: "voice_name is required to create a voice clone." });
      }
      const paths = parseSamplePaths(params.sample_file_paths);
      const ids = parseSamplePaths(params.sample_file_ids);
      const hasSamples =
        paths.length > 0 ||
        ids.length > 0 ||
        Boolean(params.sample_base64?.toString().trim()) ||
        isPlaceholder(params.sample_file_paths) ||
        isPlaceholder(params.sample_file_ids) ||
        isPlaceholder(params.sample_base64);
      if (!hasSamples) {
        issues.push({
          error: "parameter_missing",
          detail: "Provide sample_file_paths, sample_file_ids, or sample_base64 for voice cloning.",
        });
      }
    }

    if (operation === "delete_voice") {
      const confirm = parseLooseBoolean(params.confirm);
      if (confirm !== true && !isPlaceholder(params.confirm)) {
        issues.push({
          error: "invalid_parameter",
          detail: "confirm must be true to delete a voice (irreversible).",
        });
      }
    }

    for (const field of ["stability", "similarity_boost", "style"] as const) {
      const n = asOptionalNumber(params[field]);
      if (n !== undefined && (n < 0 || n > 1) && !isPlaceholder(params[field])) {
        issues.push({
          error: "invalid_parameter",
          detail: `${field} must be between 0 and 1.`,
        });
      }
    }

    return issues;
  },

  getSafeLogContext: ({ input, result, error }) => ({
    operation: input?.operation,
    voice_id: input?.voice_id,
    model_id: input?.model_id || input?.sts_model_id || input?.stt_model_id,
    output_format: input?.output_format,
    text_length: typeof input?.text === "string" ? input.text.length : undefined,
    has_audio_input: Boolean(input?.file_path || input?.file_id || input?.base64),
    storage_path: result?.storage_path,
    file_id: result?.file_id,
    provider_request_id: result?.provider_request_id,
    error_message: error?.message,
  }),

  run: async (ctx: NodeExecutionContext) => {
    const apiKey = requireApiKey(ctx);
    const input = ctx.input;
    const operation = input.operation as Operation;

    switch (operation) {
      case "text_to_speech":
        return runTextToSpeech(ctx, apiKey, input);
      case "speech_to_text":
        return runSpeechToText(ctx, apiKey, input);
      case "speech_to_speech":
        return runSpeechToSpeech(ctx, apiKey, input);
      case "list_voices":
        return runListVoices(ctx, apiKey, input);
      case "get_voice":
        return runGetVoice(ctx, apiKey, input);
      case "create_voice_clone":
        return runCreateVoiceClone(ctx, apiKey, input);
      case "delete_voice":
        return runDeleteVoice(ctx, apiKey, input);
      default:
        throw new Error(`Unknown ElevenLabs operation: ${operation}`);
    }
  },
});

async function runTextToSpeech(
  ctx: NodeExecutionContext,
  apiKey: string,
  input: Record<string, any>,
) {
  const text = String(input.text || "").trim();
  if (!text) throw new Error("text is required for text_to_speech.");

  const voiceId = String(input.voice_id || "").trim();
  if (!voiceId) throw new Error("voice_id is required for text_to_speech.");

  const modelId = String(input.model_id || DEFAULT_TTS_MODEL).trim() || DEFAULT_TTS_MODEL;
  const maxChars = maxCharsForModel(modelId);
  if (text.length > maxChars) {
    throw new Error(
      `Text length (${text.length}) exceeds the ${maxChars} character limit for model '${modelId}'.`,
    );
  }

  const formatInfo = resolveOutputFormat(input.output_format);
  const { storageClient, bucketName, bucketId } = await resolveBucket(ctx, input.bucket);

  const body: Record<string, unknown> = {
    text,
    model_id: modelId,
  };
  if (input.language_code?.toString().trim()) {
    body.language_code = String(input.language_code).trim();
  }
  const voiceSettings = buildVoiceSettings(input);
  if (voiceSettings) body.voice_settings = voiceSettings;

  const binary = await elevenLabsBinary(apiKey, {
    method: "POST",
    path: `/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
    query: { output_format: formatInfo.format },
    headers: { "Content-Type": "application/json", Accept: "*/*" },
    body: JSON.stringify(body),
    abortSignal: ctx.abortSignal,
  });

  return uploadGeneratedAudio({
    storageClient,
    bucketName,
    bucketId,
    bytes: binary.bytes,
    formatInfo,
    prefix: input.prefix,
    expiresMinutes: input.expires_minutes,
    extras: {
      voice_id: voiceId,
      model_id: modelId,
      ...providerExtras(binary.meta),
    },
  });
}

async function runSpeechToText(
  ctx: NodeExecutionContext,
  apiKey: string,
  input: Record<string, any>,
) {
  const { storageClient, bucketName } = await resolveBucket(ctx, input.bucket);
  const audio = await loadAudioInput(
    storageClient,
    {
      bucket: bucketName,
      file_path: input.file_path,
      file_id: input.file_id,
      base64: input.base64,
    },
    { abortSignal: ctx.abortSignal },
  );

  const form = new FormData();
  appendFileToForm(form, "file", audio);
  form.append("model_id", String(input.stt_model_id || DEFAULT_STT_MODEL));
  if (input.language_code?.toString().trim()) {
    form.append("language_code", String(input.language_code).trim());
  }
  const diarize = parseLooseBoolean(input.diarize);
  if (diarize !== undefined) {
    form.append("diarize", String(diarize));
  }
  const numSpeakers = asOptionalNumber(input.num_speakers);
  if (numSpeakers !== undefined) {
    form.append("num_speakers", String(Math.min(Math.max(Math.round(numSpeakers), 1), 32)));
  }
  if (input.timestamps_granularity) {
    form.append("timestamps_granularity", String(input.timestamps_granularity));
  }

  const { body, meta } = await elevenLabsMultipartJson(apiKey, {
    path: "/v1/speech-to-text",
    form,
    abortSignal: ctx.abortSignal,
  });

  return {
    status: "completed",
    text: body?.text ?? body?.transcript ?? "",
    language_code: body?.language_code,
    words: body?.words,
    ...body,
    model_id: String(input.stt_model_id || DEFAULT_STT_MODEL),
    ...providerExtras(meta),
  };
}

async function runSpeechToSpeech(
  ctx: NodeExecutionContext,
  apiKey: string,
  input: Record<string, any>,
) {
  const voiceId = String(input.voice_id || "").trim();
  if (!voiceId) throw new Error("voice_id is required for speech_to_speech.");

  const modelId = String(input.sts_model_id || DEFAULT_STS_MODEL).trim() || DEFAULT_STS_MODEL;
  const formatInfo = resolveOutputFormat(input.output_format);
  const { storageClient, bucketName, bucketId } = await resolveBucket(ctx, input.bucket);

  const audio = await loadAudioInput(
    storageClient,
    {
      bucket: bucketName,
      file_path: input.file_path,
      file_id: input.file_id,
      base64: input.base64,
    },
    { abortSignal: ctx.abortSignal },
  );

  const form = new FormData();
  appendFileToForm(form, "audio", audio);
  form.append("model_id", modelId);
  const voiceSettings = buildVoiceSettings(input);
  if (voiceSettings) {
    form.append("voice_settings", JSON.stringify(voiceSettings));
  }
  const removeNoise = parseLooseBoolean(input.remove_background_noise);
  if (removeNoise !== undefined) {
    form.append("remove_background_noise", String(removeNoise));
  }

  const binary = await elevenLabsMultipartBinary(apiKey, {
    path: `/v1/speech-to-speech/${encodeURIComponent(voiceId)}`,
    query: { output_format: formatInfo.format },
    form,
    abortSignal: ctx.abortSignal,
  });

  return uploadGeneratedAudio({
    storageClient,
    bucketName,
    bucketId,
    bytes: binary.bytes,
    formatInfo,
    prefix: input.prefix,
    expiresMinutes: input.expires_minutes,
    extras: {
      voice_id: voiceId,
      model_id: modelId,
      ...providerExtras(binary.meta),
    },
  });
}

async function runListVoices(
  ctx: NodeExecutionContext,
  apiKey: string,
  input: Record<string, any>,
) {
  const pageSizeRaw = asOptionalNumber(input.page_size) ?? 20;
  const pageSize = Math.min(Math.max(Math.round(pageSizeRaw), 1), 100);

  const body = await elevenLabsJson(apiKey, {
    method: "GET",
    path: "/v2/voices",
    query: {
      page_size: pageSize,
      next_page_token: input.next_page_token?.toString().trim() || undefined,
      search: input.search?.toString().trim() || undefined,
    },
    abortSignal: ctx.abortSignal,
  });

  const voices = Array.isArray(body?.voices)
    ? body.voices.map((v: any) => ({
        voice_id: v.voice_id,
        name: v.name,
        category: v.category,
        description: v.description,
        labels: v.labels,
        preview_url: v.preview_url,
      }))
    : [];

  return {
    status: "completed",
    voices,
    has_more: Boolean(body?.has_more),
    next_page_token: body?.next_page_token ?? null,
    total_count: typeof body?.total_count === "number" ? body.total_count : null,
    page_count: voices.length,
  };
}

async function runGetVoice(
  ctx: NodeExecutionContext,
  apiKey: string,
  input: Record<string, any>,
) {
  const voiceId = String(input.voice_id || "").trim();
  if (!voiceId) throw new Error("voice_id is required for get_voice.");

  const body = await elevenLabsJson(apiKey, {
    method: "GET",
    path: `/v1/voices/${encodeURIComponent(voiceId)}`,
    abortSignal: ctx.abortSignal,
  });

  return {
    status: "completed",
    voice_id: body?.voice_id ?? voiceId,
    voice: body,
    name: body?.name,
    category: body?.category,
    description: body?.description,
    labels: body?.labels,
    preview_url: body?.preview_url,
  };
}

async function runCreateVoiceClone(
  ctx: NodeExecutionContext,
  apiKey: string,
  input: Record<string, any>,
) {
  const name = String(input.voice_name || "").trim();
  if (!name) throw new Error("voice_name is required to create a voice clone.");

  const { storageClient, bucketName } = await resolveBucket(ctx, input.bucket);
  const paths = parseSamplePaths(input.sample_file_paths);
  const ids = parseSamplePaths(input.sample_file_ids);
  const loadOpts = { abortSignal: ctx.abortSignal };

  const samples: LoadedAudio[] = [];
  let totalSampleBytes = 0;
  const pushSample = (sample: LoadedAudio) => {
    totalSampleBytes += sample.bytes.byteLength;
    if (totalSampleBytes > MAX_CLONE_TOTAL_BYTES) {
      throw new Error(
        `Clone samples exceed the ${Math.round(MAX_CLONE_TOTAL_BYTES / (1024 * 1024))} MB aggregate limit ` +
          `(${totalSampleBytes} bytes). Use fewer or shorter samples.`,
      );
    }
    samples.push(sample);
  };

  for (const filePath of paths) {
    pushSample(
      await loadAudioInput(storageClient, { bucket: bucketName, file_path: filePath }, loadOpts),
    );
  }
  for (const fileId of ids) {
    pushSample(
      await loadAudioInput(storageClient, { bucket: bucketName, file_id: fileId }, loadOpts),
    );
  }
  if (input.sample_base64?.toString().trim()) {
    pushSample(
      await loadAudioInput(
        storageClient,
        {
          bucket: bucketName,
          base64: input.sample_base64,
          filename: "sample.mp3",
        },
        loadOpts,
      ),
    );
  }

  if (!samples.length) {
    throw new Error("Provide at least one audio sample for voice cloning.");
  }

  const form = new FormData();
  form.append("name", name);
  if (input.voice_description?.toString().trim()) {
    form.append("description", String(input.voice_description).trim());
  }
  if (input.labels != null && input.labels !== "") {
    let parsed: unknown = input.labels;
    if (typeof input.labels === "string") {
      try {
        parsed = JSON.parse(input.labels.trim());
      } catch (error: any) {
        throw new Error(`Invalid labels JSON: ${error?.message || String(error)}`);
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("labels must be a JSON object.");
    }
    form.append("labels", JSON.stringify(parsed));
  }
  const removeNoise = parseLooseBoolean(input.remove_background_noise);
  if (removeNoise !== undefined) {
    form.append("remove_background_noise", String(removeNoise));
  }
  for (const sample of samples) {
    appendFileToForm(form, "files", sample);
  }

  const { body, meta } = await elevenLabsMultipartJson(apiKey, {
    path: "/v1/voices/add",
    form,
    abortSignal: ctx.abortSignal,
  });

  return {
    status: "completed",
    voice_id: body?.voice_id,
    requires_verification: Boolean(body?.requires_verification),
    name,
    ...providerExtras(meta),
  };
}

async function runDeleteVoice(
  ctx: NodeExecutionContext,
  apiKey: string,
  input: Record<string, any>,
) {
  if (parseLooseBoolean(input.confirm) !== true) {
    throw new Error("confirm must be true to delete a voice (irreversible).");
  }
  const voiceId = String(input.voice_id || "").trim();
  if (!voiceId) throw new Error("voice_id is required for delete_voice.");

  const body = await elevenLabsJson(apiKey, {
    method: "DELETE",
    path: `/v1/voices/${encodeURIComponent(voiceId)}`,
    abortSignal: ctx.abortSignal,
  });

  return {
    status: "ok",
    ok: true,
    voice_id: voiceId,
    ...(typeof body === "object" && body ? body : {}),
  };
}
