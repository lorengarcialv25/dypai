import { verticalAIOperation, pcmWavSeconds, VerticalAIRuntimeError } from "../../../core/vertical-ai-runtime";
import { defineNode, type NodeExecutionContext, type NodeValidationIssue } from "../types";
import { StorageClient } from "../../../core/storage";
import { getSettings } from "../../../core/config";
import { loadAudioInput } from "../_shared/audio-input";
import {
  enforceManagedTranscriptionPolicy,
  recordManagedAIUsage,
  type ManagedAIBillingResult,
} from "../ai/managed";
import {
  estimateCostUsdFromBytes,
  estimateTranscriptionCostUsd,
  MANAGED_TRANSCRIPTION_PROVIDER,
  normalizeAudioMime,
  ALLOWED_AUDIO_MIME,
  MIN_AUDIO_BYTES,
  TranscriptionProviderError,
  transcribeAudioManaged,
} from "./provider";

const DEFAULT_BUCKET = "dypai-storage";

function isPlaceholder(value: unknown): boolean {
  return typeof value === "string" && value.includes("${");
}

function transcriptionCreditsFromUsd(costUsd: number): number {
  const target = getSettings().AI_CREDIT_TARGET_PROVIDER_COST_USD || 0.13;
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0.01;
  return Math.max(0.01, Math.round((costUsd / target) * 1_000_000) / 1_000_000);
}

export const AudioTranscriptionNode = defineNode({
  type: "audio_transcription",
  displayName: "Audio Transcription",
  description:
    "Transcribe audio to text with DYPAI Managed AI (OpenAI). No API key required. Consumes AI Credits.",
  icon: "lucide:audio-lines",
  color: "#8b5cf6",
  version: "0.1.0",
  category: "AI",
  callableByAgent: true,

  parameters: [
    {
      name: "bucket",
      displayName: "Bucket",
      type: "string",
      default: DEFAULT_BUCKET,
      description: "Storage bucket that holds the audio file.",
      visibility: "user",
    },
    {
      name: "file_path",
      displayName: "File Path",
      type: "string",
      required: false,
      description: "Storage path of the audio. Omit when using file_id or base64.",
      typeOptions: {
        widget: "file_picker",
        allowedExtensions: [
          ".mp3", ".wav", ".ogg", ".m4a", ".webm", ".flac", ".opus", ".aac",
          ".mp4",
        ],
      },
      visibility: "both",
    },
    {
      name: "file_id",
      displayName: "File ID",
      type: "string",
      required: false,
      description: "Storage object id of the audio.",
      visibility: "both",
    },
    {
      name: "base64",
      displayName: "Base64 Audio",
      type: "string",
      required: false,
      description: "Raw or data-URL base64 audio. Prefer file_path/file_id for large files.",
      visibility: "agent",
    },
    {
      name: "language_code",
      displayName: "Language Code",
      type: "string",
      required: false,
      description: "Optional ISO-639-1 hint (e.g. es, en). Improves accuracy for mixed-language speech.",
      placeholder: "es",
      visibility: "both",
    },
  ],

  output_schema: {
    type: "object",
    additionalProperties: true,
    properties: {
      status: { type: "string" },
      text: { type: "string" },
      language_code: { type: "string" },
      provider: { type: "string" },
      model_id: { type: "string" },
      duration_seconds: { type: "number" },
      provider_request_id: { type: "string" },
      managed_ai_billing: { type: "object", additionalProperties: true },
    },
  },

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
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

    if (
      params.language_code != null &&
      String(params.language_code).trim() &&
      !isPlaceholder(params.language_code)
    ) {
      const lang = String(params.language_code).trim();
      if (!/^[a-zA-Z]{2}(-[a-zA-Z]{2})?$/.test(lang)) {
        issues.push({
          error: "invalid_parameter",
          detail: "language_code must be an ISO-639-1 code (e.g. es, en, pt-BR).",
        });
      }
    }

    return issues;
  },

  getSafeLogContext: ({ input, result, error }) => ({
    has_file_path: Boolean(input?.file_path),
    has_file_id: Boolean(input?.file_id),
    has_base64: Boolean(input?.base64),
    language_code: input?.language_code,
    provider: result?.provider,
    model_id: result?.model_id,
    duration_seconds: result?.duration_seconds,
    text_length: typeof result?.text === "string" ? result.text.length : undefined,
    provider_request_id: result?.provider_request_id,
    error_message: error?.message,
  }),

  run: async (ctx: NodeExecutionContext) => {
    const settings = getSettings();
    const bucket = (ctx.input.bucket || DEFAULT_BUCKET).trim() || DEFAULT_BUCKET;
    const language = ctx.input.language_code
      ? String(ctx.input.language_code).trim().slice(0, 2).toLowerCase()
      : undefined;

    const storageClient = new StorageClient(undefined, ctx.context.currentUser);
    const audio = await loadAudioInput(
      storageClient,
      {
        bucket,
        file_path: ctx.input.file_path,
        file_id: ctx.input.file_id,
        base64: ctx.input.base64,
      },
      {
        abortSignal: ctx.abortSignal,
        maxBytes: settings.TRANSCRIPTION_MAX_BYTES,
      },
    );

    const mime = normalizeAudioMime(audio.mimeType);
    if (mime && !ALLOWED_AUDIO_MIME.has(mime)) {
      throw new Error(`Formato de audio no soportado: ${mime}`);
    }
    if (audio.bytes.byteLength < MIN_AUDIO_BYTES) {
      throw new Error("El audio está vacío o es demasiado corto.");
    }

    const estimatedCostUsd = estimateCostUsdFromBytes(audio.bytes.byteLength);
    const estimatedCredits = transcriptionCreditsFromUsd(estimatedCostUsd);
    await enforceManagedTranscriptionPolicy(estimatedCredits);

    let result;
    try {
      result = await verticalAIOperation(ctx, `openai/${settings.TRANSCRIPTION_MODEL}`, Buffer.from(audio.bytes).toString('base64'),
        quote => {
          const seconds = pcmWavSeconds(audio.bytes);
          if (quote.kind !== 'audio' || audio.bytes.length > quote.max_input_bytes || !quote.max_audio_seconds || seconds > quote.max_audio_seconds
              || !quote.audio_usd_per_second || quote.audio_usd_per_second <= 0) throw new VerticalAIRuntimeError('unsupported_cost_bound');
          return (seconds + 1) * quote.audio_usd_per_second + quote.request_usd;
        },
        () => transcribeAudioManaged(audio, {language, abortSignal: ctx.abortSignal}),
        (value, quote) => value.durationSeconds != null && value.durationSeconds >= 0
          ? value.durationSeconds * Number(quote.audio_usd_per_second) + quote.request_usd : null,
      );
    } catch (error: any) {
      if (error instanceof TranscriptionProviderError) {
        throw new Error(error.message);
      }
      throw error;
    }

    const providerCostUsd = estimateTranscriptionCostUsd(result.usage);
    // If the provider omitted usage, fall back to the byte-based estimate so we
    // still meter workflow usage (Studio dictation remains free separately).
    const billableCostUsd = providerCostUsd > 0 ? providerCostUsd : estimatedCostUsd;
    const credits = transcriptionCreditsFromUsd(billableCostUsd);

    let managedBilling: ManagedAIBillingResult | null = null;
    if (billableCostUsd > 0) {
      managedBilling = await recordManagedAIUsage({
        provider: MANAGED_TRANSCRIPTION_PROVIDER,
        model: result.modelId,
        generationId: result.providerRequestId,
        inputTokens: result.usage.inputTokens || 0,
        outputTokens: result.usage.outputTokens || 0,
        totalTokens: result.usage.totalTokens || 0,
        openrouterCostUsd: billableCostUsd,
        creditsOverride: credits,
        outputMode: "transcription",
        audioSeconds: result.durationSeconds ?? result.usage.seconds,
        ctx,
      });
    }

    return {
      status: "completed",
      text: result.text,
      language_code: result.languageCode ?? language ?? null,
      provider: result.provider,
      model_id: result.modelId,
      duration_seconds: result.durationSeconds ?? null,
      provider_request_id: result.providerRequestId ?? null,
      ...(managedBilling ? { managed_ai_billing: managedBilling } : {}),
    };
  },
});
