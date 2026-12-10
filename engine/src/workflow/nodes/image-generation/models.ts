/**
 * Catálogo de modelos y helpers puros del nodo `image_generation`.
 *
 * Portado desde dypai-mcp-cloud (`images_sdk/handlers.py`, `pricing.py`, `optimize.py`).
 * La generación de imágenes en DYPAI usa OpenRouter vía el endpoint
 * `chat/completions` con `modalities: ["image"]` + `image_config` (no el endpoint
 * `/images/generations` de OpenAI). Estas funciones son puras y testeables.
 */

export const DEFAULT_IMAGE_MODEL = "black-forest-labs/flux.2-pro";
export const DEFAULT_ASPECT_RATIO = "16:9";
export const DEFAULT_IMAGE_SIZE = "medium";

export const ASPECT_RATIOS = ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9"] as const;
export const IMAGE_SIZES = ["small", "medium", "large"] as const;

/** Tope defensivo: una sola imagen no debería superar 8MB de bytes crudos. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** OpenRouter puede tardar en generar; igual que el MCP usamos 120s. */
export const OPENROUTER_IMAGE_TIMEOUT_MS = 120_000;

export const IMAGE_SYSTEM_PROMPT =
  "You generate production-quality raster assets for web/app builders. Return exactly one image.";

export interface ImageModelInfo {
  value: string;
  label: string;
  /** Coste de referencia por imagen en USD (OpenRouter, 2026-05). Solo informativo. */
  approxCostUsd: number;
}

/** Catálogo de modelos soportados (espejo de IMAGE_MODEL_COST_USD del MCP). */
export const IMAGE_MODELS: ImageModelInfo[] = [
  { value: "black-forest-labs/flux.2-pro", label: "Flux 2 Pro (recomendado)", approxCostUsd: 0.045 },
  { value: "black-forest-labs/flux.2-klein-4b", label: "Flux 2 Klein 4B", approxCostUsd: 0.015 },
  { value: "black-forest-labs/flux-1.1-pro", label: "Flux 1.1 Pro", approxCostUsd: 0.04 },
  { value: "black-forest-labs/flux-pro", label: "Flux Pro", approxCostUsd: 0.055 },
  { value: "black-forest-labs/flux-dev", label: "Flux Dev", approxCostUsd: 0.025 },
  { value: "black-forest-labs/flux-schnell", label: "Flux Schnell (rápido/barato)", approxCostUsd: 0.003 },
  { value: "google/gemini-3.1-flash-image-preview", label: "Gemini 3.1 Flash Image", approxCostUsd: 0.067 },
  { value: "google/gemini-2.5-flash-image", label: "Gemini 2.5 Flash Image", approxCostUsd: 0.039 },
  { value: "google/gemini-3-pro-image-preview", label: "Gemini 3 Pro Image", approxCostUsd: 0.137 },
  { value: "google/imagen-4", label: "Imagen 4", approxCostUsd: 0.04 },
  { value: "google/imagen-4-ultra", label: "Imagen 4 Ultra", approxCostUsd: 0.06 },
  { value: "recraft-ai/recraft-v3", label: "Recraft V3", approxCostUsd: 0.04 },
  { value: "recraft-ai/recraft-v3-svg", label: "Recraft V3 (SVG)", approxCostUsd: 0.08 },
  { value: "ideogram/ideogram-v3-quality", label: "Ideogram V3 Quality", approxCostUsd: 0.09 },
];

export const IMAGE_MODEL_VALUES = new Set(IMAGE_MODELS.map((m) => m.value));

const FLUX_MODEL_PATTERN = /^black-forest-labs\/flux/i;

/**
 * Flux / Recraft esperan modalidad solo-imagen; los modelos estilo Gemini
 * quieren ambas. (Portado de `_image_modalities_for_model`.)
 */
export function imageModalitiesForModel(model: string): string[] {
  if (/^recraft\//i.test(model) || FLUX_MODEL_PATTERN.test(model)) return ["image"];
  return ["image", "text"];
}

/**
 * Devuelve el `image_size` de OpenRouter cuando el proveedor lo soporta, o `null`
 * para omitirlo. (Portado de `image_size_for_model` + SIZE_PRESETS.)
 */
export function imageSizeForModel(model: string, size: string): string | null {
  if (/^google\//i.test(model)) {
    // Google soporta 2K; el tier "large" lo pide para más resolución.
    return size === "large" ? "2K" : "1K";
  }
  if (FLUX_MODEL_PATTERN.test(model)) {
    return "1K";
  }
  return null;
}

/**
 * Construye el prompt final que se envía al modelo. (Portado de
 * `_build_generation_prompt`, sin la inferencia de "purpose" específica del MCP.)
 */
export function buildGenerationPrompt(args: {
  prompt: string;
  aspectRatio: string;
  style?: string;
  negativePrompt?: string;
}): string {
  const parts = [
    `Aspect ratio: ${args.aspectRatio}`,
    args.style ? `Style direction: ${args.style}` : "",
    `Visual request: ${args.prompt}`,
    args.negativePrompt ? `Avoid: ${args.negativePrompt}` : "",
    "",
    "Create one polished, production-ready visual asset.",
    "No watermarks, fake UI text, illegible typography, brand logos, or text overlays unless explicitly requested.",
  ];
  return parts.filter((part) => part !== "").join("\n");
}

/** Extrae un data-URL de imagen de un valor arbitrario. (Portado de `_data_url_from_value`.) */
export function dataUrlFromValue(value: any): string | null {
  if (typeof value === "string" && value.startsWith("data:image/")) return value;
  if (!value || typeof value !== "object") return null;
  for (const key of ["url", "image_url", "imageUrl"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.startsWith("data:image/")) return candidate;
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof candidate.url === "string" &&
      candidate.url.startsWith("data:image/")
    ) {
      return candidate.url;
    }
  }
  return null;
}

/**
 * Busca la imagen en la respuesta de OpenRouter: primero en
 * `choices[].message.images[]`, luego en `choices[].message.content[]`.
 * (Portado de `_extract_image_data_url`.)
 */
export function extractImageDataUrl(body: any): string {
  const choices = body?.choices;
  if (!Array.isArray(choices)) {
    throw new Error("La respuesta del proveedor de imágenes no incluye 'choices'.");
  }
  for (const choice of choices) {
    const message = choice?.message;
    if (!message || typeof message !== "object") continue;
    if (Array.isArray(message.images)) {
      for (const image of message.images) {
        const url = dataUrlFromValue(image);
        if (url) return url;
      }
    }
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        const url = dataUrlFromValue(part);
        if (url) return url;
      }
    }
  }
  throw new Error(
    "El proveedor de imágenes no devolvió ninguna imagen. Prueba un prompt más claro o un modelo distinto."
  );
}

const DATA_URL_PATTERN = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

export interface DecodedImage {
  bytes: Buffer;
  mime: string;
  extension: string;
}

/** Decodifica un data-URL base64 a bytes + mime + extensión. (Portado de `_decode_data_url`.) */
export function decodeDataUrl(dataUrl: string): DecodedImage {
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (!match) {
    throw new Error("El proveedor de imágenes no devolvió una imagen base64 soportada.");
  }
  const mime = match[1].toLowerCase().replace("image/jpg", "image/jpeg");
  const base64 = match[2].replace(/\s+/g, "");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0) {
    throw new Error("El proveedor de imágenes devolvió una imagen vacía.");
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`La imagen generada es demasiado grande (${bytes.length} bytes).`);
  }
  const extension = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];
  return { bytes, mime, extension };
}

/**
 * Best-effort: extrae el coste real (USD) del bloque `usage` de OpenRouter.
 * (Portado de `_extract_actual_cost_usd`.)
 */
export function extractActualCostUsd(body: any): number {
  const usage = body?.usage;
  if (!usage || typeof usage !== "object") return 0;
  for (const key of ["provider_cost_usd", "openrouter_cost_usd", "cost"]) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

// ─── Créditos (espejo del MCP `images_sdk/pricing.py`) ───────────────────
//
// El cobro debe ser idéntico al del MCP/builder: `credits = round(usd / rate, 6)`
// con rate por defecto 0.13 (env AI_CREDIT_TARGET_PROVIDER_COST_USD), tope 5.0, y
// una tabla de coste de referencia para no cobrar $0 si el proveedor no reporta coste.

/** Tarifa USD→crédito por defecto (igual que `DEFAULT_TARGET_PROVIDER_COST_USD` del MCP). */
export const DEFAULT_IMAGE_CREDIT_RATE_USD = 0.13;
/** Coste de referencia cuando el modelo no está en la tabla (nunca cobrar $0). */
export const FALLBACK_UNKNOWN_MODEL_COST_USD = 0.05;
/** Tope defensivo de créditos por imagen. */
export const MAX_CREDITS_PER_IMAGE = 5.0;

const IMAGE_MODEL_COST_USD = new Map<string, number>(IMAGE_MODELS.map((m) => [m.value, m.approxCostUsd]));

const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

/** Multiplicador de coste por tamaño (Gemini "large"=2K cuesta ×1.35; Flux es flat). */
function imageSizeCostMultiplier(model: string, size: string): number {
  if (/^google\//i.test(model)) return size === "large" ? 1.35 : 1.0;
  return 1.0;
}

/** Coste de referencia (USD) de una imagen por modelo+tamaño. (Espejo de `quote_image`.) */
export function referenceImageCostUsd(model: string, size: string): number {
  const base = IMAGE_MODEL_COST_USD.get(model) ?? FALLBACK_UNKNOWN_MODEL_COST_USD;
  return round6(base * imageSizeCostMultiplier(model, size));
}

/** Convierte coste USD → créditos como el MCP: `round(usd / rate, 6)`, con tope MAX. */
export function imageCreditsFromUsd(costUsd: number, rate?: number): number {
  const effectiveRate = rate && rate > 0 ? rate : DEFAULT_IMAGE_CREDIT_RATE_USD;
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.min(round6(costUsd / effectiveRate), MAX_CREDITS_PER_IMAGE);
}
