import { makeVerticalAIFetch } from "../../../core/vertical-ai-runtime";
import { defineNode, type NodeExecutionContext, type NodeValidationIssue } from "../types";
import { getSettings } from "../../../core/config";
import { logger } from "../../../core/logger";
import { userLogAI } from "../../../core/userLog";
import { StorageClient } from "../../../core/storage";
import {
  MANAGED_OPENROUTER_PROVIDER,
  enforceManagedImagePolicy,
  fetchOpenRouterGenerationCostUsd,
  recordManagedAIUsage,
  resolveManagedAIApiKey,
  type ManagedAIBillingResult,
} from "../ai/managed";
import {
  ASPECT_RATIOS,
  buildGenerationPrompt,
  DEFAULT_ASPECT_RATIO,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_SIZE,
  decodeDataUrl,
  extractActualCostUsd,
  extractImageDataUrl,
  imageCreditsFromUsd,
  IMAGE_SIZES,
  IMAGE_SYSTEM_PROMPT,
  imageModalitiesForModel,
  imageSizeForModel,
  OPENROUTER_IMAGE_TIMEOUT_MS,
  referenceImageCostUsd,
} from "./models";

const DEFAULT_BUCKET = "dypai-storage";
const DEFAULT_PREFIX = "ai-images";
const DEFAULT_EXPIRES_MINUTES = 1440; // 24h
const MIN_EXPIRES_MINUTES = 5;
const MAX_EXPIRES_MINUTES = 10080; // 7 días

interface ImageGenerationInput {
  prompt?: string;
  aspect_ratio?: string;
  size?: string;
  style?: string;
  negative_prompt?: string;
  bucket?: string;
  prefix?: string;
  expires_minutes?: number;
}

function buildSignal(ctx: NodeExecutionContext): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(OPENROUTER_IMAGE_TIMEOUT_MS);
  return ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeoutSignal]) : timeoutSignal;
}

export const ImageGenerationNode = defineNode({
  type: "image_generation",
  displayName: "Image Generation",
  description:
    "Genera imágenes con IA gestionada por DYPAI a partir de un prompt y las guarda en tu storage. El modelo lo gestiona la plataforma. Consume AI Credits del plan.",
  icon: "lucide:image",
  color: "#8b5cf6",
  version: "0.1.0",
  category: "AI",
  parameters: [
    {
      name: "prompt",
      displayName: "Prompt",
      type: "string",
      required: true,
      description: "Descripción visual de la imagen a generar.",
      placeholder: "ej: Fondo abstracto con degradado suave azul y violeta, estilo minimalista",
      typeOptions: { widget: "prompt_editor", rows: 4 },
    },
    {
      name: "aspect_ratio",
      displayName: "Relación de aspecto",
      type: "options",
      default: DEFAULT_ASPECT_RATIO,
      options: [
        { name: "16:9 (banner / hero)", value: "16:9" },
        { name: "1:1 (cuadrado)", value: "1:1" },
        { name: "4:3", value: "4:3" },
        { name: "3:4 (vertical)", value: "3:4" },
        { name: "9:16 (móvil / story)", value: "9:16" },
        { name: "21:9 (ultra-wide)", value: "21:9" },
      ],
      required: false,
    },
    {
      name: "size",
      displayName: "Tamaño",
      type: "options",
      default: DEFAULT_IMAGE_SIZE,
      options: [
        { name: "Pequeño (~512px)", value: "small" },
        { name: "Medio (~1K)", value: "medium" },
        { name: "Grande (~1K/2K)", value: "large" },
      ],
      required: false,
    },
    {
      name: "style",
      displayName: "Estilo (opcional)",
      type: "string",
      required: false,
      description: "Dirección de estilo: marca, iluminación, materiales, mood…",
      placeholder: "ej: fotografía de producto, luz suave, fondo neutro",
    },
    {
      name: "negative_prompt",
      displayName: "Evitar (opcional)",
      type: "string",
      required: false,
      description: "Elementos que el modelo debe evitar.",
      placeholder: "ej: texto, marcas de agua, distorsiones",
    },
    {
      name: "bucket",
      displayName: "Bucket",
      type: "string",
      default: DEFAULT_BUCKET,
      required: false,
      description: "Bucket de storage donde se guarda la imagen (nombre/slug o id). Se valida que exista antes de generar.",
      visibility: "user",
    },
    {
      name: "prefix",
      displayName: "Carpeta (prefix)",
      type: "string",
      default: DEFAULT_PREFIX,
      required: false,
      description: "Prefijo/carpeta dentro del bucket.",
      visibility: "user",
    },
    {
      name: "expires_minutes",
      displayName: "Validez de la URL (min)",
      type: "number",
      default: DEFAULT_EXPIRES_MINUTES,
      required: false,
      description: `Minutos de validez de la URL firmada (${MIN_EXPIRES_MINUTES}–${MAX_EXPIRES_MINUTES}).`,
      visibility: "user",
    },
  ],

  output_schema: {
    type: "object",
    properties: {
      url: { type: "string", description: "URL firmada para acceder a la imagen generada." },
      file_id: { type: "string", description: "ID del archivo en storage." },
      file_path: { type: "string", description: "Ruta lógica del archivo." },
      storage_path: { type: "string", description: "Ruta física en el bucket." },
      bucket: { type: "string", description: "Nombre/slug del bucket destino." },
      bucket_id: { type: "string", description: "ID (UUID) del bucket destino." },
      mime_type: { type: "string" },
      size_bytes: { type: "number" },
      model: { type: "string" },
      aspect_ratio: { type: "string" },
      size: { type: "string" },
      expires_in_minutes: { type: "number" },
      managed_ai_billing: {
        type: "object",
        description: "Detalle del consumo de AI Credits para esta generación.",
      },
    },
  },

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { prompt, aspect_ratio, size, expires_minutes } = params;
    const isPlaceholder = (v: any) => typeof v === "string" && v.includes("${");

    if (typeof prompt === "string" && prompt.trim().length === 0 && !isPlaceholder(prompt)) {
      issues.push({ error: "parameter_missing", detail: "'Prompt' no puede estar vacío." });
    }

    if (typeof aspect_ratio === "string" && aspect_ratio.trim().length > 0 && !isPlaceholder(aspect_ratio)) {
      if (!ASPECT_RATIOS.includes(aspect_ratio.trim() as any)) {
        issues.push({
          error: "invalid_parameter",
          detail: `'aspect_ratio' inválido. Valores: ${ASPECT_RATIOS.join(", ")}.`,
        });
      }
    }

    if (typeof size === "string" && size.trim().length > 0 && !isPlaceholder(size)) {
      if (!IMAGE_SIZES.includes(size.trim() as any)) {
        issues.push({ error: "invalid_parameter", detail: `'size' inválido. Valores: ${IMAGE_SIZES.join(", ")}.` });
      }
    }

    if (expires_minutes !== undefined && expires_minutes !== null && expires_minutes !== "" && !isPlaceholder(expires_minutes)) {
      const mins = Number(expires_minutes);
      if (Number.isNaN(mins) || mins < MIN_EXPIRES_MINUTES || mins > MAX_EXPIRES_MINUTES) {
        issues.push({
          error: "invalid_parameter",
          detail: `'expires_minutes' debe estar entre ${MIN_EXPIRES_MINUTES} y ${MAX_EXPIRES_MINUTES}.`,
        });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const input = ctx.input as ImageGenerationInput;
    const prompt = (input.prompt || "").trim();
    if (!prompt) throw new Error("El prompt de la imagen es obligatorio.");

    // El modelo lo decide la plataforma (env AI_DEFAULT_IMAGE_MODEL); no es
    // configurable por el usuario ni por el agente — cualquier input.model se ignora.
    const settings = getSettings();
    const model = (settings.AI_DEFAULT_IMAGE_MODEL || DEFAULT_IMAGE_MODEL).trim();
    const aspectRatio = ASPECT_RATIOS.includes((input.aspect_ratio || "") as any)
      ? (input.aspect_ratio as string)
      : DEFAULT_ASPECT_RATIO;
    const size = IMAGE_SIZES.includes((input.size || "") as any) ? (input.size as string) : DEFAULT_IMAGE_SIZE;
    const requestedBucket = (input.bucket || DEFAULT_BUCKET).trim() || DEFAULT_BUCKET;
    const prefix = (input.prefix || DEFAULT_PREFIX).trim() || DEFAULT_PREFIX;
    const expiresMinutes = Math.min(
      Math.max(Number(input.expires_minutes) || DEFAULT_EXPIRES_MINUTES, MIN_EXPIRES_MINUTES),
      MAX_EXPIRES_MINUTES
    );

    // 1. Política DYPAI Managed + pre-flight de saldo ≥ coste estimado (paridad MCP):
    //    plan habilitado, organización, rate limit y AI Credits suficientes ANTES de
    //    gastar una generación real en el proveedor.
    const estimatedCredits = imageCreditsFromUsd(
      referenceImageCostUsd(model, size),
      settings.AI_CREDIT_TARGET_PROVIDER_COST_USD
    );
    await enforceManagedImagePolicy(model, estimatedCredits);
    const apiKey = resolveManagedAIApiKey();

    // 2. Resolver el bucket destino (acepta nombre/slug o id) ANTES de generar:
    //    así fallamos rápido si está mal configurado, sin gastar una generación real.
    const storageClient = new StorageClient(undefined, ctx.context.currentUser);
    let bucketName = requestedBucket;
    let bucketId: string | null = null;
    try {
      const bucketRecord = (await storageClient.getBucket(requestedBucket)) as any;
      if (bucketRecord) {
        bucketName = bucketRecord.name || requestedBucket;
        bucketId = bucketRecord.id ?? null;
      }
    } catch (error: any) {
      if (error?.statusCode === 404) {
        throw new Error(
          `El bucket '${requestedBucket}' no existe en este proyecto. Créalo primero o indica un bucket válido (nombre o id).`
        );
      }
      // Otros errores de resolución no bloquean: el upload los reevaluará.
    }

    // 3. Construir la petición a OpenRouter (chat/completions + modalities image).
    const baseUrl = settings.OPENROUTER_BASE_URL.replace(/\/$/, "");
    const generationPrompt = buildGenerationPrompt({
      prompt,
      aspectRatio,
      style: input.style,
      negativePrompt: input.negative_prompt,
    });
    const imageConfig: Record<string, string> = { aspect_ratio: aspectRatio };
    const imageSize = imageSizeForModel(model, size);
    if (imageSize) imageConfig.image_size = imageSize;

    const payload = {
      model,
      stream: false,
      temperature: 0.7,
      modalities: imageModalitiesForModel(model),
      image_config: imageConfig,
      provider: { sort: "throughput", allow_fallbacks: true },
      messages: [
        { role: "system", content: IMAGE_SYSTEM_PROMPT },
        { role: "user", content: generationPrompt },
      ],
    };

    try {
      const response = await makeVerticalAIFetch(ctx)(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": settings.OPENROUTER_SITE_URL,
          "X-Title": settings.OPENROUTER_APP_NAME,
        },
        body: JSON.stringify(payload),
        signal: buildSignal(ctx),
      });

      const rawText = await response.text();
      if (!response.ok) {
        let errMsg = rawText.slice(0, 400);
        try {
          const errBody: any = JSON.parse(rawText);
          const fromError =
            errBody?.error?.message ?? (typeof errBody?.error === "string" ? errBody.error : "");
          if (fromError) errMsg = fromError;
        } catch {
          /* respuesta no-JSON: usamos el texto recortado */
        }
        throw new Error(`La generación de imagen falló (${response.status}): ${errMsg || response.statusText}`);
      }

      let body: any;
      try {
        body = JSON.parse(rawText);
      } catch {
        throw new Error("El proveedor de imágenes devolvió una respuesta no válida (no-JSON).");
      }

      // 4. Extraer y decodificar la imagen.
      const dataUrl = extractImageDataUrl(body);
      const { bytes, mime, extension } = decodeDataUrl(dataUrl);

      // 5. Subir al storage del proyecto y firmar una URL de acceso.
      const filename = `${crypto.randomUUID()}.${extension}`;
      const uploaded = (await storageClient.uploadFile(bucketName, filename, bytes, mime, prefix)) as any;
      const storagePath = uploaded?.name || `${prefix}/${filename}`;
      const signed = (await storageClient.signDownload(bucketName, storagePath, expiresMinutes, false)) as any;
      const url = signed?.signed_url || signed?.url || signed?.signedUrl || null;

      // 6. Registrar consumo y descontar AI Credits — MISMO cálculo que el MCP:
      //    credits = round(costeUSD / tarifa, 6), tarifa = AI_CREDIT_TARGET_PROVIDER_COST_USD.
      //    Coste = real de OpenRouter; si el proveedor no lo reporta, coste de referencia
      //    por modelo+tamaño (para no cobrar $0). Mismo pool y tope que el MCP.
      let openrouterCostUsd = extractActualCostUsd(body);
      if (!openrouterCostUsd) {
        openrouterCostUsd = await fetchOpenRouterGenerationCostUsd(body?.id);
      }
      if (!openrouterCostUsd) {
        openrouterCostUsd = referenceImageCostUsd(model, size);
      }
      const imageCredits = imageCreditsFromUsd(openrouterCostUsd, settings.AI_CREDIT_TARGET_PROVIDER_COST_USD);
      const managedBilling: ManagedAIBillingResult | null = await recordManagedAIUsage({
        provider: MANAGED_OPENROUTER_PROVIDER,
        model,
        generationId: body?.id,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        openrouterCostUsd,
        creditsOverride: imageCredits,
        outputMode: "image",
        ctx,
      });

      logger.info(`[ImageGeneration] Generada imagen ${mime} (${bytes.length} bytes) con ${model}`);

      return {
        url,
        file_id: uploaded?.id,
        file_path: storagePath,
        storage_path: storagePath,
        bucket: bucketName,
        bucket_id: bucketId ?? uploaded?.bucket_id ?? null,
        mime_type: uploaded?.mime_type || mime,
        size_bytes: uploaded?.size ?? bytes.length,
        model,
        aspect_ratio: aspectRatio,
        size,
        expires_in_minutes: expiresMinutes,
        ...(managedBilling ? { managed_ai_billing: managedBilling } : {}),
      };
    } catch (error: any) {
      userLogAI.providerError(MANAGED_OPENROUTER_PROVIDER, model, error?.message || String(error));
      throw error;
    }
  },
});
