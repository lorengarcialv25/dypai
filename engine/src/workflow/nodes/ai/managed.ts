import { isVerticalAIProject, makeVerticalAIFetch, verticalAIRequest, verticalAIOptions, type RuntimeFlags } from "../../../core/vertical-ai-runtime";
import postgres from "postgres";
import { AICreditError } from "../../../core/ai-credit-error";
import { currentAIBillingOrigin, usesCreatorAICredits } from "../../../core/ai-billing-origin";
import { randomUUID } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { requestConfigStorage } from "../../../core/db";
import { getSettings } from "../../../core/config";
import { isDraftMode } from "../../../core/current-project";
import { logger } from "../../../core/logger";
import { redisClient } from "../../../core/redis";
import type { NodeExecutionContext } from "../types";
import {
  PLATFORM_CREDIT_RESOURCE_MANAGED_AI,
  platformResourceCodeForOutputMode,
  type ManagedAIOutputMode,
} from "./resourceCodes";
import {
  ALL_OPENROUTER_SERVER_TOOL_NAMES,
  makeServerToolsFetch,
  type OpenRouterServerToolName,
  type OpenRouterServerToolPayload,
} from "./server-tools";

export const MANAGED_OPENROUTER_PROVIDER = "openrouter";
export const AI_USAGE_METRIC_CODE = "ai_managed_usage_usd";

export interface ManagedAIPolicy {
  enabled: boolean;
  organizationId: string;
  projectId: string;
  subscriptionPlan: string;
  monthlyIncludedUsd: number;
  /** @deprecated Legacy project cap; organization-funded calls use the shared wallet. */
  monthlyHardLimitUsd: number;
  markupRate: number;
  rateLimitRpm: number;
  maxOutputTokens: number;
  allowedModels: string[];
  /** Semantic alias → OpenRouter model_id (cheap, fast, balanced, smart, …). */
  aliases: Record<string, string>;
  allowedServerTools: OpenRouterServerToolName[];
  /** Vertical del proyecto, si lo es. Viene de la config ya resuelta. */
  verticalSlug: string | null;
  /** Los previews/drafts son trabajo de Studio, no runtime publicado. */
  draftMode: boolean;
}

export type ManagedAIFunding = "creator_wallet" | "vertical_included";

export type ManagedAIReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export interface ManagedAIUsage {
  provider: string;
  model: string;
  generationId?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /**
   * Provider cost in USD. Historically named for OpenRouter; also used for
   * managed transcription (OpenAI) and other platform-billed providers.
   */
  openrouterCostUsd: number;
  outputMode: ManagedAIOutputMode;
  /**
   * Créditos ya calculados por el caller. Si se define, se descuentan estos en
   * lugar de derivarlos con `calculateManagedAICredits` (que usa la tarifa/redondeo
   * de texto). Lo usan las imágenes para cobrar igual que el MCP (tarifa 0.13 +
   * round(6) + tope), reutilizando el mismo ledger y pool de AI Credits.
   */
  creditsOverride?: number;
  /** Audio duration in seconds when outputMode is transcription (for ledger quantity). */
  audioSeconds?: number;
  ctx: NodeExecutionContext;
}

export interface ManagedAIBillingResult {
  openrouter_cost_usd: number;
  charged_usd: number;
  included_applied_usd: number;
  billable_usd: number;
  ai_credits_charged: number;
  ai_credit_public_value_usd: number;
  ai_credit_target_provider_cost_usd: number;
  ai_credit_source: string;
  ai_credits_remaining: number | null;
  platform_credit_event_id?: string | null;
  platform_credit_idempotency_key?: string | null;
  platform_credit_idempotent_replay?: boolean;
}

export interface ManagedAICreditPricing {
  publicCreditUsd: number;
  targetProviderCostUsd: number;
  roundingIncrement: number;
  minimumChargeCredits: number;
}

interface ManagedAICreditDeduction {
  creditsRequested: number;
  creditsCharged: number;
  source: string;
  remaining: number;
  monthlyCredits: number;
  purchasedCredits: number;
  previousTotal: number;
  platformEventId?: string | null;
  idempotencyKey?: string | null;
  idempotentReplay?: boolean;
}

let billingDb: ReturnType<typeof postgres> | null = null;
const localRateWindows = new Map<string, { count: number; resetAt: number }>();
let aiCreditPricingCache: { pricing: ManagedAICreditPricing; expiresAt: number } | null = null;
let platformCreditEventsLedgerCache: { available: boolean; expiresAt: number } | null = null;
const FALLBACK_AI_CREDIT_PRICING: ManagedAICreditPricing = {
  publicCreditUsd: 0.15,
  targetProviderCostUsd: 0.08,
  roundingIncrement: 0.01,
  minimumChargeCredits: 0.01,
};
const AI_CREDIT_PRICING_CACHE_TTL_MS = 5 * 60 * 1000;
const AI_CREDIT_PRICING_REDIS_TTL_SECONDS = Math.floor(AI_CREDIT_PRICING_CACHE_TTL_MS / 1000);
const AI_CREDIT_PRICING_REDIS_KEY = "ai-credit-pricing:v1:ai";
const PLATFORM_CREDIT_LEDGER_CACHE_TTL_MS = 60_000;
const SYSTEM_CREDIT_USER_ID = "00000000-0000-0000-0000-000000000000";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Ventana FIJA: la caducidad se pone solo al abrir la ventana (primera llamada) y
// no se renueva con las siguientes. Antes se renovaba en cada llamada, así que el
// contador solo volvía a cero tras `ttl` ms SIN llamadas: «N por minuto» era en la
// práctica «N seguidas sin una pausa de un minuto» y cortaba procesos por lotes que
// iban muy por debajo del límite (Atomo Sound, 25-nov-2026: ~12/min con tope 30).
// La rama PTTL < 0 repara una clave que se quedara sin caducidad.
export const RATE_LIMIT_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', key) or '0')
if current >= limit then
  local pttl = redis.call('PTTL', key)
  if pttl < 0 then
    redis.call('PEXPIRE', key, ttl)
    pttl = ttl
  end
  return {0, current, pttl}
end
current = redis.call('INCR', key)
if current == 1 or redis.call('PTTL', key) < 0 then
  redis.call('PEXPIRE', key, ttl)
end
return {1, current, redis.call('PTTL', key)}
`;

function getBillingDb() {
  if (!billingDb) {
    const url = getSettings().CONFIG_DATABASE_URL;
    if (!url) return null;
    billingDb = postgres(url, {
      max: 3,
      idle_timeout: 30,
      connect_timeout: 10,
      prepare: false,
    });
  }
  return billingDb;
}

function parseAllowedModels(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry || "").trim()).filter(Boolean);
  }
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((entry) => String(entry || "").trim()).filter(Boolean);
    }
  } catch {
    // Comma-separated env var.
  }
  return trimmed.split(",").map((entry) => entry.trim()).filter(Boolean);
}

/** Parse alias=model pairs from env string or a plain object (ProjectConfig). */
export function parseModelAliases(value: unknown): Record<string, string> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, string> = {};
    for (const [rawAlias, rawModel] of Object.entries(value as Record<string, unknown>)) {
      const alias = String(rawAlias || "").trim().toLowerCase();
      const modelId = String(rawModel || "").trim();
      if (alias && modelId) out[alias] = modelId;
    }
    return out;
  }
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  if (!trimmed) return {};
  const out: Record<string, string> = {};
  for (const entry of trimmed.split(",")) {
    const pair = entry.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const alias = pair.slice(0, eq).trim().toLowerCase();
    const modelId = pair.slice(eq + 1).trim();
    if (alias && modelId) out[alias] = modelId;
  }
  return out;
}

const MANAGED_REASONING_EFFORTS = new Set<ManagedAIReasoningEffort>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

/** Parse model=effort or alias@model=effort pairs, rejecting unknown values. */
export function parseModelReasoningEfforts(
  value: unknown,
): Record<string, ManagedAIReasoningEffort> {
  if (typeof value !== "string" || !value.trim()) return {};
  const out: Record<string, ManagedAIReasoningEffort> = {};
  for (const entry of value.split(",")) {
    const pair = entry.trim();
    if (!pair) continue;
    const eq = pair.lastIndexOf("=");
    if (eq <= 0) continue;
    const modelId = pair.slice(0, eq).trim();
    const effort = pair.slice(eq + 1).trim().toLowerCase() as ManagedAIReasoningEffort;
    if (modelId && MANAGED_REASONING_EFFORTS.has(effort)) {
      out[modelId] = effort;
    }
  }
  return out;
}

export function managedAIProviderOptions(
  model: string,
  configuredEfforts: unknown = getSettings().AI_MODEL_REASONING_EFFORTS,
  requestedModel?: string,
  aliases: Record<string, string> = {},
): Record<string, Record<string, ManagedAIReasoningEffort>> | undefined {
  const efforts = parseModelReasoningEfforts(configuredEfforts);
  const alias = typeof requestedModel === "string"
    ? requestedModel.trim().toLowerCase()
    : "";
  // Scope overrides to BOTH alias and resolved model: two tiers may share a
  // provider model, but a remapped/disallowed tier must not leak its old effort
  // into the fallback model. Explicit model IDs retain the per-model policy.
  const effort = (alias && !alias.includes("/") && aliases[alias] === model
    ? efforts[`${alias}@${model}`]
    : undefined) ?? efforts[model];
  if (!effort) return undefined;
  // @ai-sdk/openai parses provider options under the `openai` key even when
  // its transport points at OpenRouter. It serializes this as
  // `reasoning_effort`, which OpenRouter accepts for supported reasoning models.
  return {
    openai: {
      reasoningEffort: effort,
    },
  };
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value * 1_000_000) / 1_000_000);
}

function roundCredits(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value * 1_000_000) / 1_000_000);
}

export function calculateManagedAICredits(openrouterCostUsd: number, pricing: ManagedAICreditPricing): number {
  if (!Number.isFinite(openrouterCostUsd) || openrouterCostUsd <= 0) return 0;
  const targetProviderCost = pricing.targetProviderCostUsd > 0
    ? pricing.targetProviderCostUsd
    : FALLBACK_AI_CREDIT_PRICING.targetProviderCostUsd;
  const increment = pricing.roundingIncrement > 0
    ? pricing.roundingIncrement
    : FALLBACK_AI_CREDIT_PRICING.roundingIncrement;
  const minimum = pricing.minimumChargeCredits > 0
    ? pricing.minimumChargeCredits
    : FALLBACK_AI_CREDIT_PRICING.minimumChargeCredits;
  const rawCredits = openrouterCostUsd / targetProviderCost;
  const rounded = Math.ceil(rawCredits / increment) * increment;
  return roundCredits(Math.max(rounded, minimum));
}

export function isManagedAIProvider(providerId: string): boolean {
  return providerId === MANAGED_OPENROUTER_PROVIDER;
}

export function getManagedAIPolicy(): ManagedAIPolicy {
  const settings = getSettings();
  const config = typeof requestConfigStorage?.getStore === "function"
    ? requestConfigStorage.getStore()
    : undefined;
  return {
    enabled: config?.ai_managed_enabled ?? settings.AI_MANAGED_ENABLED,
    organizationId: config?.organization_id || "",
    projectId: config?.project_id || settings.PROJECT_ID,
    subscriptionPlan: config?.subscription_plan || "starter",
    monthlyIncludedUsd: Number(config?.ai_monthly_included_usd ?? settings.AI_MONTHLY_INCLUDED_USD ?? 0),
    monthlyHardLimitUsd: Number(config?.ai_monthly_hard_limit_usd ?? settings.AI_MONTHLY_HARD_LIMIT_USD ?? 0),
    markupRate: Number(config?.ai_markup_rate ?? settings.AI_MARKUP_RATE ?? 0.15),
    rateLimitRpm: Number(config?.ai_rate_limit_rpm ?? settings.AI_RATE_LIMIT_RPM ?? 10),
    maxOutputTokens: Number(config?.ai_max_output_tokens ?? settings.AI_MAX_OUTPUT_TOKENS ?? 1024),
    allowedModels: parseAllowedModels(config ? config.ai_enabled_models : settings.AI_ALLOWED_MODELS),
    aliases: parseModelAliases(
      config?.ai_model_aliases ?? settings.AI_MODEL_ALIASES,
    ),
    verticalSlug: config?.vertical_slug ?? null,
    draftMode: isDraftMode(),
    allowedServerTools: parseAllowedServerTools(
      (config as unknown as { ai_allowed_server_tools?: unknown } | undefined)
        ?.ai_allowed_server_tools,
    ),
  };
}

function parseAllowedServerTools(raw: unknown): OpenRouterServerToolName[] {
  const parsed = parseAllowedModels(raw);
  if (parsed.length === 0) {
    return [...ALL_OPENROUTER_SERVER_TOOL_NAMES];
  }

  const allowed = new Set<string>(ALL_OPENROUTER_SERVER_TOOL_NAMES);
  return parsed.filter((entry): entry is OpenRouterServerToolName => allowed.has(entry));
}

export function enforceManagedServerToolsPolicy(
  requested: OpenRouterServerToolName[],
  policy: ManagedAIPolicy = getManagedAIPolicy(),
): void {
  if (requested.length === 0) return;

  const allowed = new Set(policy.allowedServerTools);
  for (const tool of requested) {
    if (!allowed.has(tool)) {
      throw new Error(
        `La server tool '${tool}' no está permitida en este plan de DYPAI Managed AI.`,
      );
    }
  }
}

export function getOpenRouterModel(
  model: string,
  apiKey: string,
  serverTools: OpenRouterServerToolPayload[] = [],
  ctx?: NodeExecutionContext,
) {
  const settings = getSettings();
  const guardedFetch = makeVerticalAIFetch(ctx, globalThis.fetch.bind(globalThis));
  const fetchImpl = serverTools.length > 0
    ? makeServerToolsFetch(guardedFetch, serverTools)
    : guardedFetch;

  const openrouter = createOpenAI({
    apiKey,
    baseURL: settings.OPENROUTER_BASE_URL,
    name: MANAGED_OPENROUTER_PROVIDER,
    headers: {
      "HTTP-Referer": settings.OPENROUTER_SITE_URL,
      "X-Title": settings.OPENROUTER_APP_NAME,
    },
    fetch: fetchImpl,
  });
  return openrouter.chat(model);
}

export function resolveManagedAIApiKey(): string {
  const apiKey = getSettings().OPENROUTER_API_KEY || "";
  if (!apiKey) {
    // Only reachable where the platform key is absent (self-hosted servers):
    // say what to use instead, the run must not look like a DYPAI outage.
    throw new Error(
      "DYPAI Managed AI (provider 'openrouter') no está disponible en este servidor: falta OPENROUTER_API_KEY. " +
      "Usa provider 'openai', 'anthropic' o 'gemini' con una credencial propia (credential), " +
      "o llama a OpenRouter con un nodo http_request y una credencial http_request.",
    );
  }
  return apiKey;
}

export function isManagedAIModelAvailabilityError(error: unknown): boolean {
  const message = String((error as any)?.message || error || "").toLowerCase();
  if (!message) return false;
  if (!message.includes("model") && !message.includes("endpoint")) return false;
  return (
    message.includes("not found")
    || message.includes("does not exist")
    || message.includes("not available")
    || message.includes("no endpoints")
    || message.includes("not a valid model")
    || message.includes("deprecated")
    || message.includes("no access")
    || message.includes("do not have access")
    || message.includes("not supported")
  );
}

export function managedAIModelAvailabilityError(model: string, error: unknown): Error {
  const detail = String((error as any)?.message || error || "").slice(0, 300);
  return new Error(
    `El modelo '${model}' no está disponible en OpenRouter o no acepta peticiones con la clave actual. ` +
    "Ejecuta list_ai_models y elige un modelo activo para este proyecto. " +
    "Si el modelo sigue saliendo como activo, desactívalo en Model Gateway / AI_ALLOWED_MODELS hasta actualizar el catálogo. " +
    `Detalle del proveedor: ${detail}`,
  );
}

export function clampManagedMaxOutputTokens(requested: unknown, policy: ManagedAIPolicy): number {
  const requestedNumber = Number(requested || policy.maxOutputTokens);
  const safeRequested = Number.isFinite(requestedNumber) && requestedNumber > 0
    ? Math.floor(requestedNumber)
    : policy.maxOutputTokens;
  return Math.max(1, Math.min(safeRequested, Math.max(1, policy.maxOutputTokens)));
}

/**
 * Resolve the model for a DYPAI Managed run. The managed model is a PLATFORM
 * decision (the allowlist), not something flows hardcode — so a flow can leave
 * it unset and the platform default applies. Semantic aliases (cheap, fast,
 * balanced, smart) are resolved from ai_model_aliases before falling back.
 * When the requested value is empty or not an OpenRouter id (e.g. the node's
 * generic "gpt-4o" default), fall back to the platform default. An explicit
 * OpenRouter id is kept as-is and still allowlist-checked by enforceManagedAIPolicy.
 */
function resolvePlatformDefaultModel(policy: ManagedAIPolicy): string {
  if (policy.allowedModels.length === 0) {
    throw new Error("No hay modelos de DYPAI Managed AI activos para este proyecto.");
  }
  const preferred = (getSettings().AI_DEFAULT_MODEL || "").trim();
  return preferred && policy.allowedModels.includes(preferred)
    ? preferred
    : policy.allowedModels[0];
}

export function resolveManagedModel(requested: unknown, policy: ManagedAIPolicy): string {
  const value = typeof requested === "string" ? requested.trim() : "";
  if (value && value.includes("/")) return value;

  if (value) {
    const aliasKey = value.toLowerCase();
    const aliasTarget = policy.aliases[aliasKey];
    if (aliasTarget && policy.allowedModels.includes(aliasTarget)) {
      return aliasTarget;
    }
  }

  return resolvePlatformDefaultModel(policy);
}

export async function enforceManagedAIPolicy(model: string, maxOutputTokens: number): Promise<ManagedAIPolicy> {
  const policy = getManagedAIPolicy();
  if (!policy.enabled) {
    throw new Error("DYPAI Managed AI no está disponible en este plan.");
  }
  if (!policy.organizationId) {
    throw new Error("DYPAI Managed AI requiere una organización asociada al proyecto.");
  }
  if (policy.allowedModels.length === 0) {
    throw new Error("No hay modelos de DYPAI Managed AI activos para este proyecto.");
  }
  if (!policy.allowedModels.includes(model)) {
    throw new Error(`El modelo '${model}' no está activo para este proyecto.`);
  }
  if (maxOutputTokens > policy.maxOutputTokens) {
    throw new Error(`Este plan permite hasta ${policy.maxOutputTokens} tokens de salida por llamada de IA.`);
  }

  await enforceManagedAIRateLimit(policy);
  await enforceManagedAIFundingPolicy(policy);

  return policy;
}

/**
 * Política de DYPAI Managed AI para generación de imágenes.
 *
 * A diferencia de `enforceManagedAIPolicy`, no aplica el límite de output tokens
 * ni la allowlist de modelos de texto (las imágenes se cobran por imagen, no por
 * token, y el catálogo de modelos lo valida el propio nodo). Reutiliza el mismo
 * rate limit, saldo de AI Credits y tope mensual que el texto.
 *
 * `AI_IMAGE_ALLOWED_MODELS` (opcional, lista separada por comas) actúa como
 * kill-switch de operación: si está definida, restringe los modelos permitidos.
 *
 * `estimatedCredits` (opcional): si se pasa, hace pre-flight de saldo ≥ coste
 * estimado (paridad con el MCP `has_credits(org, quote.credits_to_charge)`), para
 * no generar/pagar al proveedor cuando el saldo no cubre la imagen.
 */
export async function getManagedAICreditBalance(organizationId: string): Promise<number> {
  const db = getBillingDb();
  if (!db) return 0;
  const [row] = await db`
    SELECT COALESCE(monthly_credits, 0)::float8 + COALESCE(purchased_credits, 0)::float8 AS credits
    FROM public.ai_credits_balance
    WHERE organization_id = ${organizationId}::uuid
  `;
  return Number(row?.credits || 0);
}

export interface ManagedAIFundingDependencies {
  enforceCreditBalance: (policy: ManagedAIPolicy) => Promise<void>;
  getCreditBalance: (organizationId: string) => Promise<number>;
  enforceVerticalCap: (policy: ManagedAIPolicy) => Promise<void>;
}

export interface ManagedAIFundingOptions {
  estimatedCredits?: number;
  estimatedCreditPurpose?: "generar la imagen" | "transcribir";
  /** Test seam and consistency hook for callers that already resolved funding. */
  funding?: ManagedAIFunding;
  deps?: ManagedAIFundingDependencies;
}

const DEFAULT_MANAGED_AI_FUNDING_DEPS: ManagedAIFundingDependencies = {
  enforceCreditBalance: enforceManagedAICreditBalance,
  getCreditBalance: getManagedAICreditBalance,
  enforceVerticalCap: enforceVerticalRuntimeMonthlyCap,
};

/**
 * Apply the funding-specific gates after the shared rate limit.
 *
 * Published vertical runtime is included in the vertical subscription, so it
 * must never initialize or read the creator's Studio wallet. Drafts and
 * ordinary projects use the organization's shared wallet. The legacy project
 * USD cap must not block an app because another app used the same wallet.
 */
export async function enforceManagedAIFundingPolicy(
  policy: ManagedAIPolicy,
  opts: ManagedAIFundingOptions = {},
): Promise<ManagedAIFunding> {
  const funding = usesCreatorAICredits() ? "creator_wallet" : opts.funding ?? managedAIFunding(policy);
  const deps = opts.deps ?? DEFAULT_MANAGED_AI_FUNDING_DEPS;

  if (funding === "vertical_included") {
    if (isVerticalAIProject(policy)) {
      const flags = await verticalAIRequest<RuntimeFlags>(verticalAIOptions(), '/runtime-policy');
      if (flags.enforce) return funding;
    }
    await deps.enforceVerticalCap(policy);
    return funding;
  }

  await deps.enforceCreditBalance(policy);

  const estimatedCredits = Number(opts.estimatedCredits || 0);
  if (estimatedCredits > 0) {
    const balance = await deps.getCreditBalance(policy.organizationId);
    if (balance < estimatedCredits) {
      const purpose = opts.estimatedCreditPurpose ?? "usar DYPAI Managed AI";
      throw new AICreditError(
        "AI_CREDITS_INSUFFICIENT",
        `Saldo de AI Credits insuficiente para ${purpose} (estimado ~${roundCredits(estimatedCredits)}, disponible ${roundCredits(balance)}). Compra créditos o mejora el plan.`,
      );
    }
  }

  return funding;
}

export async function enforceManagedImagePolicy(model: string, estimatedCredits?: number): Promise<ManagedAIPolicy> {
  const policy = getManagedAIPolicy();
  if (!policy.enabled) {
    throw new Error("DYPAI Managed AI no está disponible en este plan.");
  }
  if (!policy.organizationId) {
    throw new Error("DYPAI Managed AI requiere una organización asociada al proyecto.");
  }

  const allowedImageModels = parseAllowedModels(getSettings().AI_IMAGE_ALLOWED_MODELS);
  if (allowedImageModels.length > 0 && !allowedImageModels.includes(model)) {
    throw new Error(`El modelo de imagen '${model}' no está habilitado para este proyecto.`);
  }

  await enforceManagedAIRateLimit(policy);
  await enforceManagedAIFundingPolicy(policy, {
    estimatedCredits,
    estimatedCreditPurpose: "generar la imagen",
  });

  return policy;
}

/**
 * Política Managed AI para transcripción de audio (OpenAI STT directo).
 * Misma disponibilidad/rate limit/saldo/tope mensual que imagen; sin allowlist
 * de modelos OpenRouter (el modelo lo fija la plataforma vía env).
 */
export async function enforceManagedTranscriptionPolicy(
  estimatedCredits?: number,
): Promise<ManagedAIPolicy> {
  const policy = getManagedAIPolicy();
  if (!policy.enabled) {
    throw new Error("DYPAI Managed AI no está disponible en este plan.");
  }
  if (!policy.organizationId) {
    throw new Error("DYPAI Managed AI requiere una organización asociada al proyecto.");
  }

  await enforceManagedAIRateLimit(policy);
  await enforceManagedAIFundingPolicy(policy, {
    estimatedCredits,
    estimatedCreditPurpose: "transcribir",
  });

  return policy;
}

async function enforceManagedAIRateLimit(policy: ManagedAIPolicy): Promise<void> {
  if (policy.rateLimitRpm <= 0) return;
  const key = `ai-managed-rpm:${policy.projectId}`;
  const redis = redisClient.getClient();
  if (!redis) {
    const now = Date.now();
    let window = localRateWindows.get(key);
    if (!window || now >= window.resetAt) {
      window = { count: 0, resetAt: now + 60_000 };
      localRateWindows.set(key, window);
    }
    window.count += 1;
    if (window.count > policy.rateLimitRpm) {
      const retryAfter = Math.max(1, Math.ceil((window.resetAt - now) / 1000));
      throw new Error(`Rate limit de IA superado. Reintenta en ${retryAfter}s.`);
    }
    return;
  }

  try {
    const raw = await redis.eval(
      RATE_LIMIT_LUA,
      1,
      key,
      String(policy.rateLimitRpm),
      "60000",
    ) as [number, number, number];
    if (Number(raw[0]) !== 1) {
      const retryAfter = Math.max(1, Math.ceil(Math.max(Number(raw[2]) || 60_000, 1) / 1000));
      throw new Error(`Rate limit de IA superado. Reintenta en ${retryAfter}s.`);
    }
  } catch (error: any) {
    if (String(error?.message || "").startsWith("Rate limit de IA")) throw error;
    logger.error("[Managed AI] Redis rate-limit check failed", error);
    throw new Error("El limitador de IA no está disponible temporalmente.");
  }
}

async function enforceManagedAICreditBalance(policy: ManagedAIPolicy): Promise<void> {
  const db = getBillingDb();
  if (!db) {
    throw new Error("DYPAI Managed AI no está disponible: falta CONFIG_DATABASE_URL para validar AI Credits.");
  }

  await ensureCreditsBalance(db, policy);
  const [row] = await db`
    SELECT COALESCE(monthly_credits, 0)::float8 + COALESCE(purchased_credits, 0)::float8 AS credits
    FROM public.ai_credits_balance
    WHERE organization_id = ${policy.organizationId}::uuid
  `;
  if (Number(row?.credits || 0) <= 0) {
    throw new AICreditError("AI_CREDITS_EXHAUSTED", "No hay AI Credits disponibles para esta organización. Compra créditos o mejora el plan para usar DYPAI Managed AI.");
  }
}

async function ensureCreditsBalance(db: any, policy: Pick<ManagedAIPolicy, "organizationId">): Promise<void> {
  // Omitting the optional plan argument makes the SQL function resolve the
  // organization's plan. A project's compute size is not a wallet allowance.
  await db`
    SELECT public.initialize_credits_balance(${policy.organizationId}::uuid)
  `;
}

/**
 * Coste real (USD) del runtime de IA de la organización en el mes en curso,
 * leído de monthly_capacity_events. Es el único sitio donde el modo "exempt"
 * de verticales registra el coste completo: organization_usage_ledger escribe
 * cantidades a 0 en ese modo; el ledger de capacidad conserva el coste real.
 *
 * Used as the conservative rollback cap: missing accounting must fail closed,
 * otherwise a DB incident removes the only remaining spending limit.
 */
async function getVerticalRuntimeUsageThisMonth(organizationId: string): Promise<number> {
  const db = getBillingDb();
  if (!db) throw new Error("No se puede verificar el límite de IA temporalmente.");
  if (!(await hasMonthlyCapacityLedger(db))) throw new Error("No se puede verificar el límite de IA temporalmente.");
  try {
    const [row] = await db`
      SELECT COALESCE(SUM(COALESCE(actual_cost, 0)), 0)::float8 AS used
      FROM public.monthly_capacity_events
      WHERE organization_id = ${organizationId}::uuid
        AND source = 'managed_ai_runtime'
        AND occurred_at >= DATE_TRUNC('month', NOW())
        AND occurred_at < DATE_TRUNC('month', NOW()) + INTERVAL '1 month'
    `;
    return Number(row?.used || 0);
  } catch (error) {
    logger.warn(`[Managed AI] Could not read vertical runtime usage: ${error}`);
    throw new Error("No se puede verificar el límite de IA temporalmente.");
  }
}

/**
 * Tope de seguridad mensual para el runtime exento de un vertical (#104).
 * Solo actúa cuando MANAGED_AI_VERTICAL_MONTHLY_CAP_USD > 0 y la llamada va
 * por la exención (vertical + modo "exempt"); en cualquier otro caso es un
 * no-op y el comportamiento queda idéntico al actual.
 */
export async function enforceVerticalRuntimeMonthlyCap(
  policy: ManagedAIPolicy,
  opts: {
    capUsd?: number;
    mode?: VerticalRuntimeBillingMode;
    getUsage?: (organizationId: string) => Promise<number>;
  } = {},
): Promise<void> {
  const capUsd = opts.capUsd ?? Number(getSettings().MANAGED_AI_VERTICAL_MONTHLY_CAP_USD || 0);
  if (capUsd <= 0) return;
  if (!isVerticalRuntimeExempt(policy, opts.mode)) return;
  const used = await (opts.getUsage ?? getVerticalRuntimeUsageThisMonth)(policy.organizationId);
  if (used >= capUsd) {
    throw new Error("Límite mensual de seguridad de IA alcanzado para esta aplicación.");
  }
}

export function extractOpenRouterCostUsd(result: any): number {
  if (Array.isArray(result?.steps) && result.steps.length > 0) {
    const total = result.steps.reduce((sum: number, step: any) => {
      const rawCost = Number(step?.usage?.raw?.cost ?? step?.response?.body?.usage?.cost ?? 0);
      return sum + (Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0);
    }, 0);
    if (total > 0) return roundUsd(total);
  }

  const usage = result?.usage || result?.totalUsage || {};
  const raw = usage?.raw || {};
  const responseUsage = result?.response?.body?.usage || {};
  const candidates = [
    raw.cost,
    raw?.cost_details?.total,
    responseUsage.cost,
    result?.providerMetadata?.openrouter?.usage?.cost,
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value > 0) return roundUsd(value);
  }
  return 0;
}

export async function fetchOpenRouterGenerationCostUsd(generationId: string | undefined): Promise<number> {
  if (!generationId) return 0;
  const apiKey = getSettings().OPENROUTER_API_KEY;
  if (!apiKey) return 0;
  const baseUrl = getSettings().OPENROUTER_BASE_URL.replace(/\/$/, "");
  // Generation accounting can lag stream completion. Bound the fallback so
  // provider unavailability cannot hang the HTTP stream/billing indefinitely.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 250));
    try {
      const response = await fetch(`${baseUrl}/generation?id=${encodeURIComponent(generationId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) {
        const data: any = await response.json();
        const rawCost = data?.data?.total_cost ?? data?.data?.cost ?? data?.total_cost ?? data?.cost;
        if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0) return roundUsd(rawCost);
      } else {
        await response.body?.cancel();
        if (![404, 408, 429].includes(response.status) && response.status < 500) break;
      }
    } catch {
      // Retry network errors/timeouts without logging tokens or provider bodies.
    }
  }
  logger.warn("[Managed AI] Provider generation cost unavailable after bounded lookup");
  return 0;
}

export async function recordManagedAIUsage(usage: ManagedAIUsage): Promise<ManagedAIBillingResult | null> {
  const hasBillableCost = Number.isFinite(usage.openrouterCostUsd) && usage.openrouterCostUsd > 0;
  const hasTokenUsage = [usage.inputTokens, usage.outputTokens, usage.totalTokens]
    .some((value) => Number(value || 0) > 0);
  if (!hasBillableCost && !hasTokenUsage) {
    logger.warn("[Managed AI] Skipping billing ledger insert because cost and token usage were missing");
    return null;
  }

  const policy = getManagedAIPolicy();
  if (!policy.organizationId) return null;

  const db = getBillingDb();
  if (!db) {
    logger.warn("[Managed AI] CONFIG_DATABASE_URL missing; cannot record AI usage");
    return null;
  }

  const pricing = await loadManagedAICreditPricing(db);
  const platformLedgerAvailable = await hasPlatformCreditEventsLedger(db);
  // Una app de un vertical no paga su runtime del monedero del creador: es coste
  // del producto del vertical. El consumo se sigue registrando entero abajo (el
  // ledger de uso y el de capacidad); lo único que se pone a cero es el cobro.
  const funding = managedAIFunding(policy);
  const verticalIncluded = funding === "vertical_included";
  const aiCredits = verticalIncluded
    ? 0
    : usage.creditsOverride != null
      ? roundCredits(usage.creditsOverride)
      : hasBillableCost
        ? calculateManagedAICredits(usage.openrouterCostUsd, pricing)
        : 0;
  const chargedUsd = roundUsd(aiCredits * pricing.publicCreditUsd);
  const effectiveMarkupRate = hasBillableCost
    ? roundUsd(chargedUsd / usage.openrouterCostUsd - 1)
    : 0;
  const executionId = usage.ctx.context.currentUser?.execution_id || null;
  const workflowId = usage.ctx.context.currentUser?.workflow_id || null;
  const endpointName = usage.ctx.context.currentUser?.endpoint_name || null;
  const streamBillingStatus = usage.ctx.context.currentUser?.ai_stream_billing_status || null;
  const nodeId = usage.ctx.step?.id || null;

  try {
    const result = await db.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`${policy.organizationId}:ai:${new Date().toISOString().slice(0, 7)}`}))`;

      let creditDeduction: ManagedAICreditDeduction | null = null;
      if (hasBillableCost && aiCredits > 0) {
        await ensureCreditsBalance(tx, policy);
        creditDeduction = await deductManagedAICredits(tx, policy, usage, aiCredits, {
          customerValueUsd: chargedUsd,
          platformLedgerAvailable,
        });
      }
      const includedAppliedUsd = chargedUsd;
      const billableUsd = 0;
      const syncStatus = "synced";
      const creditSource = verticalIncluded
        ? "app_managed_ai_vertical_included"
        : creditDeduction?.source ?? "app_managed_ai_unbilled";
      const billingStatus = verticalIncluded
        ? "included"
        : hasBillableCost ? "charged" : "cost_missing";

      if (!creditDeduction?.idempotentReplay) {
        await tx`
          INSERT INTO public.organization_usage_ledger (
            organization_id,
            project_id,
            metric_code,
            quantity,
            quantity_unit,
            project_class,
            recorded_at,
            source,
            metadata,
            polar_sync_status
          )
          VALUES (
            ${policy.organizationId}::uuid,
            ${policy.projectId}::uuid,
            ${AI_USAGE_METRIC_CODE},
            0,
            'usd',
            ${policy.subscriptionPlan},
            NOW(),
            'engine_managed_ai_openrouter',
            ${tx.json({
              provider: usage.provider,
              model: usage.model,
              generation_id: usage.generationId || null,
              openrouter_cost_usd: roundUsd(usage.openrouterCostUsd),
              markup_rate: effectiveMarkupRate,
              charged_usd: chargedUsd,
              included_applied_usd: includedAppliedUsd,
              billable_usd: billableUsd,
              ai_credits_charged: creditDeduction?.creditsCharged ?? 0,
              ai_credits_requested: creditDeduction?.creditsRequested ?? 0,
              ai_credits_remaining: creditDeduction?.remaining ?? null,
              ai_credit_public_value_usd: pricing.publicCreditUsd,
              ai_credit_target_provider_cost_usd: pricing.targetProviderCostUsd,
              ai_credit_source: creditSource,
              ai_pricing_surface: "app_managed_ai",
              billing_status: billingStatus,
              funding,
              ai_billing_origin: currentAIBillingOrigin() ?? null,
              trigger_source: usage.ctx.context.currentUser?.trigger_source ?? null,
              stream_billing_status: streamBillingStatus,
              prompt_tokens: usage.inputTokens,
              completion_tokens: usage.outputTokens,
              total_tokens: usage.totalTokens,
              output_mode: usage.outputMode,
              execution_id: executionId,
              workflow_id: workflowId,
              endpoint_name: endpointName,
              node_id: nodeId,
              platform_credit_event_id: creditDeduction?.platformEventId ?? null,
              platform_credit_idempotency_key: creditDeduction?.idempotencyKey ?? null,
              platform_credit_idempotent_replay: false,
            })},
            ${syncStatus}
          )
        `;
      }

      return {
        openrouter_cost_usd: roundUsd(usage.openrouterCostUsd),
        charged_usd: chargedUsd,
        included_applied_usd: includedAppliedUsd,
        billable_usd: billableUsd,
        ai_credits_charged: creditDeduction?.creditsCharged ?? 0,
        ai_credit_public_value_usd: pricing.publicCreditUsd,
        ai_credit_target_provider_cost_usd: pricing.targetProviderCostUsd,
        ai_credit_source: creditSource,
        ai_credits_remaining: creditDeduction?.remaining ?? null,
        platform_credit_event_id: creditDeduction?.platformEventId ?? null,
        platform_credit_idempotency_key: creditDeduction?.idempotencyKey ?? null,
        platform_credit_idempotent_replay: creditDeduction?.idempotentReplay ?? false,
      };
    });

    // Reporting only, and deliberately after the commit: fire-and-forget so a
    // capacity row can never slow down or fail the node that just paid for an
    // LLM call. See emitManagedAICapacityEvent().
    // La clave se resuelve aquí y no desde el resultado del cobro: una llamada
    // exenta (o de coste cero) no produce apunte de crédito ni clave, y aun así
    // su consumo tiene que quedar registrado. Es la misma clave determinista que
    // usa deductManagedAICredits, así que cuando sí hay cobro coinciden.
    if (!usage.ctx.context.currentUser?.vertical_ai_enforced) void emitManagedAICapacityEvent(
      db,
      policy,
      usage,
      resolveManagedAIIdempotencyKey(policy, usage),
      usage.openrouterCostUsd,
      funding,
    ).catch((error: any) =>
      logger.warn(`[Managed AI] Could not emit monthly capacity event: ${error}`),
    );

    return result;
  } catch (error: any) {
    logger.error("[Managed AI] Failed to record AI usage", error);
    if (String(error?.message || "").includes("AI Credits insuficientes")) {
      throw error;
    }
    throw new Error("No se pudo registrar el consumo de DYPAI Managed AI.");
  }
}

async function loadManagedAICreditPricing(db: any): Promise<ManagedAICreditPricing> {
  if (aiCreditPricingCache && aiCreditPricingCache.expiresAt > Date.now()) {
    return aiCreditPricingCache.pricing;
  }

  const redis = redisClient.getClient();
  if (redis) {
    try {
      const cached = await redis.get(AI_CREDIT_PRICING_REDIS_KEY);
      if (cached) {
        const pricing = normalizeManagedAICreditPricing(JSON.parse(cached));
        cacheManagedAICreditPricing(pricing);
        return pricing;
      }
    } catch (error) {
      logger.warn(`[Managed AI] Could not read AI credit pricing from Redis: ${error}`);
    }
  }

  try {
    const [row] = await db`
      SELECT public_credit_usd, target_provider_cost_usd, rounding_increment, minimum_charge_credits
      FROM public.studio_credit_pricing
      WHERE credit_type = 'ai'
        AND active = true
      LIMIT 1
    `;
    const pricing = normalizeManagedAICreditPricing({
      publicCreditUsd: row?.public_credit_usd,
      targetProviderCostUsd: row?.target_provider_cost_usd,
      roundingIncrement: row?.rounding_increment,
      minimumChargeCredits: row?.minimum_charge_credits,
    });
    cacheManagedAICreditPricing(pricing);
    if (redis) {
      await redis.setex(AI_CREDIT_PRICING_REDIS_KEY, AI_CREDIT_PRICING_REDIS_TTL_SECONDS, JSON.stringify(pricing))
        .catch((error: any) => logger.warn(`[Managed AI] Could not write AI credit pricing to Redis: ${error}`));
    }
    return pricing;
  } catch (error) {
    logger.warn(`[Managed AI] Could not load AI credit pricing; using fallback: ${error}`);
    return FALLBACK_AI_CREDIT_PRICING;
  }
}

function cacheManagedAICreditPricing(pricing: ManagedAICreditPricing): void {
  aiCreditPricingCache = {
    pricing,
    expiresAt: Date.now() + AI_CREDIT_PRICING_CACHE_TTL_MS,
  };
}

function normalizeManagedAICreditPricing(raw: any): ManagedAICreditPricing {
  return {
    publicCreditUsd: Number(raw?.publicCreditUsd ?? raw?.public_credit_usd ?? FALLBACK_AI_CREDIT_PRICING.publicCreditUsd),
    targetProviderCostUsd: Number(raw?.targetProviderCostUsd ?? raw?.target_provider_cost_usd ?? FALLBACK_AI_CREDIT_PRICING.targetProviderCostUsd),
    roundingIncrement: Number(raw?.roundingIncrement ?? raw?.rounding_increment ?? FALLBACK_AI_CREDIT_PRICING.roundingIncrement),
    minimumChargeCredits: Number(raw?.minimumChargeCredits ?? raw?.minimum_charge_credits ?? FALLBACK_AI_CREDIT_PRICING.minimumChargeCredits),
  };
}

function resolveCreditUsageUserId(ctx: NodeExecutionContext): string {
  const candidates = [
    ctx.context.currentUser?.dypai_user_id,
    ctx.context.currentUser?.owner_user_id,
    ctx.context.currentUser?.created_by,
    ctx.context.currentUser?.id,
  ];
  for (const candidate of candidates) {
    const value = String(candidate || "").trim();
    if (UUID_RE.test(value)) return value;
  }
  return SYSTEM_CREDIT_USER_ID;
}

// ── Monthly capacity ledger ────────────────────────────────────────────────
//
// Managed AI is charged here, in this file, straight into platform_credit_events
// without ever going through the control-plane API. That is why it never reached
// monthly_capacity_events: emit_from_platform_credit() lives in the API and this
// path does not call it. Measured on 21-aug-2026, that was ~9% of all AI spend
// invisible to capacity reporting, and 100% of it for the ten dytrainer orgs
// whose only AI is their published app.
//
// This is instrumentation, not billing. The wallet stays the source of truth and
// the charge above is untouched; the emit runs AFTER the transaction commits and
// never blocks or fails the node. Losing a row here costs a calibration data
// point, never a charge.
//
// rating.v1, kept in step with app/services/billing/monthly_capacity_contract.py
// in FastAPI_DYPAI. If either side changes, change both.
const CAPACITY_RATING_POLICY_VERSION = "rating.v1";
const CAPACITY_UNIT_EUR = 0.0001;
const CAPACITY_USD_EUR = 0.92;

let capacityLedgerCache: { available: boolean; expiresAt: number } | null = null;
const CAPACITY_LEDGER_CACHE_TTL_MS = 5 * 60 * 1000;

/** USD provider cost -> integer capacity_units, half-up, same as the API side. */
export function managedAICapacityUnits(providerCostUsd: number): number {
  if (!Number.isFinite(providerCostUsd) || providerCostUsd <= 0) return 0;
  // Quantize to 4 decimals in EUR first, exactly like credit_cost_to_eur().
  const costEur = Math.round(providerCostUsd * CAPACITY_USD_EUR * 10000) / 10000;
  return Math.round(costEur / CAPACITY_UNIT_EUR);
}

// ── Vertical runtime billing ───────────────────────────────────────────────
//
// A published vertical app serves the creator's own end users, and the app was
// built by DYPAI from a fixed template: the creator did not pick the model, the
// prompts, or how much AI each screen spends. Charging their Studio wallet for
// a consumption they can neither see nor control is not a pricing model, and
// its failure mode is the worst one available -- the app goes quiet for their
// users, silently. Measured on 21-aug: three dytrainer trainers were in exactly
// that state.
//
// So on a vertical project the runtime is cost of goods of the vertical, whose
// price already scales with the number of end users. The consumption is still
// recorded in full; only the debit stops.
export type VerticalRuntimeBillingMode = "charge" | "exempt";
const DEFAULT_VERTICAL_EXEMPT_SLUGS = ["dytrainer", "dytrain"] as const;

export function parseVerticalExemptSlugs(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...new Set(
    value
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0 && entry !== "*"),
  )];
}

/**
 * The rule, as a pure function.
 *
 * Two conditions, both required: the deployment has to opt in, and the project
 * has to actually belong to a vertical. Anything unknown charges, which is the
 * behaviour that already existed and the safe direction to fail in.
 *
 * Exported so it can be tested without ambient settings — mocking the config
 * module has already leaked into unrelated test files in CI once, and a rule
 * about who gets charged is not worth a second outbreak.
 */
export function verticalRuntimeExemptDecision(
  mode: VerticalRuntimeBillingMode,
  verticalSlug: string | null,
  draftMode = false,
  exemptSlugs: readonly string[] = DEFAULT_VERTICAL_EXEMPT_SLUGS,
): boolean {
  const slug = String(verticalSlug || "").trim().toLowerCase();
  return mode === "exempt"
    && !draftMode
    && slug.length > 0
    && exemptSlugs.includes(slug);
}

export function managedAIFunding(
  policy: ManagedAIPolicy,
  opts: {
    mode?: VerticalRuntimeBillingMode;
    exemptSlugs?: readonly string[];
  } = {},
): ManagedAIFunding {
  if (usesCreatorAICredits()) return "creator_wallet";
  if (isVerticalAIProject(policy)) return "vertical_included";
  const settings = getSettings();
  const mode = opts.mode ?? settings.MANAGED_AI_VERTICAL_BILLING;
  const exemptSlugs = opts.exemptSlugs
    ?? parseVerticalExemptSlugs(settings.MANAGED_AI_VERTICAL_EXEMPT_SLUGS);
  return verticalRuntimeExemptDecision(
    mode,
    policy.verticalSlug,
    policy.draftMode === true,
    exemptSlugs,
  )
    ? "vertical_included"
    : "creator_wallet";
}

/**
 * Whether this project's managed-AI runtime should skip the wallet.
 *
 * No lookup and no cache of its own: `vertical_slug` already travels in the
 * project config that every request resolves, which is cached in Redis and
 * shared by all replicas. A per-process map would warm separately in each one
 * and a request can land on any of them.
 */
export function isVerticalRuntimeExempt(
  policy: ManagedAIPolicy,
  mode: VerticalRuntimeBillingMode = getSettings().MANAGED_AI_VERTICAL_BILLING,
): boolean {
  return managedAIFunding(policy, { mode }) === "vertical_included";
}

/** Test seam: the availability cache is module-level and would otherwise leak
 * between cases, hiding whichever branch runs second. */
export function resetManagedAICapacityLedgerCache(): void {
  capacityLedgerCache = null;
}

async function hasMonthlyCapacityLedger(db: any): Promise<boolean> {
  if (capacityLedgerCache && capacityLedgerCache.expiresAt > Date.now()) {
    return capacityLedgerCache.available;
  }
  try {
    const [row] = await db`SELECT to_regclass('public.monthly_capacity_events') AS tbl`;
    const available = Boolean(row?.tbl);
    capacityLedgerCache = { available, expiresAt: Date.now() + CAPACITY_LEDGER_CACHE_TTL_MS };
    return available;
  } catch (error) {
    logger.warn(`[Managed AI] Could not check monthly_capacity_events availability: ${error}`);
    capacityLedgerCache = { available: false, expiresAt: Date.now() + CAPACITY_LEDGER_CACHE_TTL_MS };
    return false;
  }
}

/**
 * Mirror one managed-AI charge into the monthly capacity ledger.
 *
 * Deliberately outside the billing transaction and never awaited by the caller:
 * the node has just made an LLM call, and a reporting row must not be able to
 * slow it down or fail it. `ON CONFLICT DO NOTHING` makes a replay harmless, and
 * the `credit:` prefix matches what the API emits so both sides dedupe against
 * each other if this ever moves.
 */
export async function emitManagedAICapacityEvent(
  db: any,
  policy: ManagedAIPolicy,
  usage: ManagedAIUsage,
  idempotencyKey: string | null,
  providerCostUsd: number,
  funding: ManagedAIFunding = managedAIFunding(policy),
): Promise<void> {
  if (!policy.organizationId || !idempotencyKey) return;
  // The guard is on the cost, not on the units. One capacity unit is 0.0001 EUR,
  // and a managed-AI call can easily land below that: the first real one after
  // this shipped cost 0.000054 USD, which rounds to zero units. Dropping those
  // would lose the row entirely, and a published app serving end users makes
  // many small calls -- a thousand of them add up to real money that would
  // vanish one sub-unit at a time. Recording it with capacity_units = 0 keeps
  // the euro amount in actual_cost, which is what makes them summable, and
  // matches what the API's ledger does with a zero-rated event.
  if (!Number.isFinite(providerCostUsd) || providerCostUsd <= 0) return;
  const capacityUnits = managedAICapacityUnits(providerCostUsd);
  if (!(await hasMonthlyCapacityLedger(db))) return;

  const costEur = Math.round(providerCostUsd * CAPACITY_USD_EUR * 10000) / 10000;
  const totalTokens = Number(usage.totalTokens || 0)
    || Number(usage.inputTokens || 0) + Number(usage.outputTokens || 0);

  await db`
    INSERT INTO public.monthly_capacity_events (
      organization_id,
      project_id,
      idempotency_key,
      occurred_at,
      source,
      resource_type,
      quantity,
      unit,
      classification,
      rating_policy_version,
      capacity_units,
      billable_state,
      remediation_state,
      actual_cost,
      actual_cost_currency,
      metadata
    )
    VALUES (
      ${policy.organizationId}::uuid,
      ${policy.projectId || null},
      ${`credit:${idempotencyKey}`},
      NOW(),
      'managed_ai_runtime',
      'managed_ai_runtime',
      ${totalTokens}::numeric,
      'tokens',
      'ai',
      ${CAPACITY_RATING_POLICY_VERSION},
      ${capacityUnits}::integer,
      ${funding === "vertical_included" ? "non_billable" : "billable"},
      'none',
      ${costEur}::numeric,
      'EUR',
      ${db.json({
        source: "engine_managed_ai",
        billing_surface: "app_managed_ai",
        funding,
        provider: usage.provider ?? null,
        model: usage.model ?? null,
        provider_cost_usd: roundUsd(providerCostUsd),
        fx: "rating.v1.usd_eur.0.92",
      })}::jsonb
    )
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING
  `;
}

function idempotencySegment(value: unknown, fallback: string): string {
  const cleaned = String(value || "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9._:-]/g, "_")
    .slice(0, 160);
  return cleaned || fallback;
}

export function resolveManagedAIIdempotencyKey(policy: ManagedAIPolicy, usage: ManagedAIUsage): string {
  const currentUser = usage.ctx.context.currentUser || {};
  const executionId = String(currentUser.execution_id || currentUser.request_id || "").trim();
  const generationId = String(usage.generationId || "").trim();
  const nodeId = idempotencySegment(usage.ctx.step?.id, "node");
  const outputMode = idempotencySegment(usage.outputMode, "output");
  const projectId = idempotencySegment(policy.projectId, "project");

  if (executionId) {
    return [
      PLATFORM_CREDIT_RESOURCE_MANAGED_AI,
      projectId,
      "execution",
      idempotencySegment(executionId, "execution"),
      nodeId,
      outputMode,
      idempotencySegment(generationId, "no_generation"),
    ].join(":");
  }

  if (generationId) {
    return [
      PLATFORM_CREDIT_RESOURCE_MANAGED_AI,
      projectId,
      "generation",
      idempotencySegment(generationId, "generation"),
      nodeId,
      outputMode,
    ].join(":");
  }

  // No stable provider/execution id is available. Avoid false collisions; this
  // keeps the debit safe but cannot dedupe this rare path.
  return [
    PLATFORM_CREDIT_RESOURCE_MANAGED_AI,
    projectId,
    "unkeyed",
    nodeId,
    outputMode,
    randomUUID(),
  ].join(":");
}

async function hasPlatformCreditEventsLedger(db: any): Promise<boolean> {
  if (platformCreditEventsLedgerCache && platformCreditEventsLedgerCache.expiresAt > Date.now()) {
    return platformCreditEventsLedgerCache.available;
  }

  try {
    const [row] = await db`
      SELECT to_regclass('public.platform_credit_events') IS NOT NULL AS available
    `;
    const available = Boolean(row?.available);
    platformCreditEventsLedgerCache = {
      available,
      expiresAt: Date.now() + PLATFORM_CREDIT_LEDGER_CACHE_TTL_MS,
    };
    if (!available) {
      logger.warn("[Managed AI] platform_credit_events is missing; using legacy credit debit without unified ledger");
    }
    return available;
  } catch (error) {
    logger.warn(`[Managed AI] Could not check platform_credit_events availability; using legacy debit path: ${error}`);
    platformCreditEventsLedgerCache = {
      available: false,
      expiresAt: Date.now() + PLATFORM_CREDIT_LEDGER_CACHE_TTL_MS,
    };
    return false;
  }
}

function managedAIPlatformMetadata(policy: ManagedAIPolicy, usage: ManagedAIUsage): Record<string, any> {
  const currentUser = usage.ctx.context.currentUser || {};
  return {
    source: "engine_managed_ai",
    billing_surface: "app_managed_ai",
    ai_billing_origin: currentAIBillingOrigin() ?? null,
    trigger_source: currentUser.trigger_source ?? null,
    provider: usage.provider,
    model: usage.model,
    generation_id: usage.generationId || null,
    output_mode: usage.outputMode,
    prompt_tokens: Math.max(0, Math.floor(usage.inputTokens || 0)),
    completion_tokens: Math.max(0, Math.floor(usage.outputTokens || 0)),
    total_tokens: Math.max(0, Math.floor(usage.totalTokens || 0)),
    openrouter_cost_usd: roundUsd(usage.openrouterCostUsd),
    organization_id: policy.organizationId,
    project_id: policy.projectId,
    subscription_plan: policy.subscriptionPlan,
    execution_id: currentUser.execution_id || null,
    workflow_id: currentUser.workflow_id || null,
    endpoint_name: currentUser.endpoint_name || null,
    node_id: usage.ctx.step?.id || null,
  };
}

function normalizePlatformEventMetadata(raw: any): Record<string, any> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function formatPlatformCreditReplay(row: any, idempotencyKey: string): ManagedAICreditDeduction {
  const metadata = normalizePlatformEventMetadata(row?.metadata);
  const deduction = normalizePlatformEventMetadata(metadata.deduction);
  const creditsCharged = roundCredits(Number(row?.credits_charged ?? deduction.creditsCharged ?? deduction.credits_used ?? 0));
  const remaining = roundCredits(Number(row?.balance_after ?? deduction.remaining ?? 0));
  return {
    creditsRequested: roundCredits(Number(row?.credits_requested ?? deduction.creditsRequested ?? deduction.credits_requested ?? creditsCharged)),
    creditsCharged,
    source: String(deduction.source || metadata.ai_credit_source || "app_managed_ai_replay"),
    remaining,
    monthlyCredits: Number(deduction.monthlyCredits ?? deduction.monthly_credits ?? 0),
    purchasedCredits: Number(deduction.purchasedCredits ?? deduction.purchased_credits ?? 0),
    previousTotal: Number(deduction.previousTotal ?? deduction.previous_total ?? 0),
    platformEventId: row?.id ? String(row.id) : null,
    idempotencyKey,
    idempotentReplay: true,
  };
}

async function getPlatformCreditEvent(tx: any, policy: ManagedAIPolicy, idempotencyKey: string): Promise<any | null> {
  const [row] = await tx`
    SELECT *
    FROM public.platform_credit_events
    WHERE organization_id = ${policy.organizationId}::uuid
      AND idempotency_key = ${idempotencyKey}
    LIMIT 1
  `;
  return row || null;
}

function managedAIUsageQuantity(usage: ManagedAIUsage): { quantity: number; unit: string } {
  if (usage.outputMode === "image") {
    return { quantity: 1, unit: "image" };
  }
  if (usage.outputMode === "transcription") {
    const seconds = Math.max(0, Number(usage.audioSeconds || 0));
    if (seconds > 0) {
      return { quantity: Math.round(seconds * 1000) / 1000, unit: "audio_seconds" };
    }
    return { quantity: 1, unit: "transcription" };
  }
  const tokens = Math.max(
    0,
    Math.floor(usage.totalTokens || usage.inputTokens + usage.outputTokens || 0),
  );
  return { quantity: tokens, unit: "tokens" };
}

async function claimPlatformCreditEvent(
  tx: any,
  policy: ManagedAIPolicy,
  usage: ManagedAIUsage,
  credits: number,
  customerValueUsd: number,
  idempotencyKey: string,
): Promise<any | null> {
  const { quantity, unit } = managedAIUsageQuantity(usage);
  const currentUser = usage.ctx.context.currentUser || {};
  const resourceId = String(usage.generationId || currentUser.execution_id || usage.ctx.step?.id || "").trim() || null;
  const userId = resolveCreditUsageUserId(usage.ctx);

  const [row] = await tx`
    INSERT INTO public.platform_credit_events (
      organization_id,
      project_id,
      user_id,
      event_type,
      resource_code,
      resource_id,
      quantity,
      unit,
      provider_cost_usd,
      customer_value_usd,
      credits_requested,
      credits_charged,
      monthly_credits_delta,
      purchased_credits_delta,
      grace_credits_delta,
      status,
      idempotency_key,
      metadata
    )
    VALUES (
      ${policy.organizationId}::uuid,
      ${policy.projectId}::uuid,
      ${userId},
      'debit',
      ${platformResourceCodeForOutputMode(usage.outputMode)},
      ${resourceId},
      ${quantity}::numeric,
      ${unit},
      ${roundUsd(usage.openrouterCostUsd)}::numeric,
      ${roundUsd(customerValueUsd)}::numeric,
      ${credits}::numeric,
      0,
      0,
      0,
      0,
      'reserved',
      ${idempotencyKey},
      ${tx.json(managedAIPlatformMetadata(policy, usage))}::jsonb
    )
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING
    RETURNING *
  `;
  return row || null;
}

async function commitPlatformCreditEvent(
  tx: any,
  policy: ManagedAIPolicy,
  idempotencyKey: string,
  deduction: ManagedAICreditDeduction,
  monthlyDeduct: number,
  purchasedDeduct: number,
): Promise<string | null> {
  const eventMetadata = {
    deduction: {
      creditsRequested: deduction.creditsRequested,
      creditsCharged: deduction.creditsCharged,
      credits_used: deduction.creditsCharged,
      source: deduction.source,
      remaining: deduction.remaining,
      monthlyCredits: deduction.monthlyCredits,
      monthly_credits: deduction.monthlyCredits,
      purchasedCredits: deduction.purchasedCredits,
      purchased_credits: deduction.purchasedCredits,
      previousTotal: deduction.previousTotal,
      previous_total: deduction.previousTotal,
    },
    committed_by: "dypai-engine",
  };

  const [row] = await tx`
    UPDATE public.platform_credit_events
    SET
      credits_charged = ${deduction.creditsCharged}::numeric,
      monthly_credits_delta = ${-roundCredits(monthlyDeduct)}::numeric,
      purchased_credits_delta = ${-roundCredits(purchasedDeduct)}::numeric,
      grace_credits_delta = 0,
      balance_after = ${deduction.remaining}::numeric,
      status = 'committed',
      metadata = metadata || ${tx.json(eventMetadata)}::jsonb
    WHERE organization_id = ${policy.organizationId}::uuid
      AND idempotency_key = ${idempotencyKey}
      AND status = 'reserved'
    RETURNING id
  `;

  if (!row?.id) {
    throw new Error("No se pudo confirmar el evento de créditos de DYPAI Managed AI.");
  }
  return String(row.id);
}

async function deductManagedAICredits(
  tx: any,
  policy: ManagedAIPolicy,
  usage: ManagedAIUsage,
  creditsRequested: number,
  options: {
    customerValueUsd: number;
    platformLedgerAvailable: boolean;
  },
): Promise<ManagedAICreditDeduction> {
  const credits = roundCredits(creditsRequested);
  if (credits <= 0) {
    return {
      creditsRequested: 0,
      creditsCharged: 0,
      source: "none",
      remaining: 0,
      monthlyCredits: 0,
      purchasedCredits: 0,
      previousTotal: 0,
      platformEventId: null,
      idempotencyKey: null,
      idempotentReplay: false,
    };
  }

  const idempotencyKey = resolveManagedAIIdempotencyKey(policy, usage);
  if (options.platformLedgerAvailable) {
    const existing = await getPlatformCreditEvent(tx, policy, idempotencyKey);
    if (existing) {
      if (String(existing.status || "") === "committed") {
        return formatPlatformCreditReplay(existing, idempotencyKey);
      }
      throw new Error("Ya hay un cobro de DYPAI Managed AI en curso para esta ejecución.");
    }

    const claimed = await claimPlatformCreditEvent(
      tx,
      policy,
      usage,
      credits,
      options.customerValueUsd,
      idempotencyKey,
    );
    if (!claimed) {
      const replay = await getPlatformCreditEvent(tx, policy, idempotencyKey);
      if (replay && String(replay.status || "") === "committed") {
        return formatPlatformCreditReplay(replay, idempotencyKey);
      }
      throw new Error("No se pudo reservar el evento de créditos de DYPAI Managed AI.");
    }
  }

  const [row] = await tx`
    WITH current_balance AS (
      SELECT monthly_credits, purchased_credits
      FROM public.ai_credits_balance
      WHERE organization_id = ${policy.organizationId}::uuid
      FOR UPDATE
    ),
    calc AS (
      SELECT
        monthly_credits AS previous_monthly_credits,
        purchased_credits AS previous_purchased_credits,
        LEAST(monthly_credits, ${credits}::numeric) AS monthly_deduct,
        LEAST(purchased_credits, GREATEST(${credits}::numeric - monthly_credits, 0)) AS purchased_deduct,
        (monthly_credits + purchased_credits) AS previous_total
      FROM current_balance
    ),
    guard AS (
      SELECT *
      FROM calc
      WHERE previous_total >= ${credits}::numeric
    ),
    updated AS (
      UPDATE public.ai_credits_balance b
      SET monthly_credits = GREATEST(g.previous_monthly_credits - g.monthly_deduct, 0),
          purchased_credits = GREATEST(g.previous_purchased_credits - g.purchased_deduct, 0),
          updated_at = NOW()
      FROM guard g
      WHERE b.organization_id = ${policy.organizationId}::uuid
      RETURNING b.monthly_credits, b.purchased_credits
    )
    SELECT
      g.previous_total,
      g.monthly_deduct,
      g.purchased_deduct,
      u.monthly_credits,
      u.purchased_credits
    FROM guard g, updated u
  `;

  if (!row) {
    throw new Error("AI Credits insuficientes para cubrir esta llamada de DYPAI Managed AI.");
  }

  const monthlyDeduct = Number(row.monthly_deduct || 0);
  const purchasedDeduct = Number(row.purchased_deduct || 0);
  const creditsCharged = roundCredits(monthlyDeduct + purchasedDeduct);
  const monthlyCredits = Number(row.monthly_credits || 0);
  const purchasedCredits = Number(row.purchased_credits || 0);
  const remaining = roundCredits(monthlyCredits + purchasedCredits);
  const source = monthlyDeduct > 0 && purchasedDeduct > 0
    ? "app_managed_ai_split"
    : purchasedDeduct > 0
      ? "app_managed_ai_purchased"
      : "app_managed_ai_monthly";

  await tx`
    INSERT INTO public.ai_credits_usage (
      organization_id,
      user_id,
      session_id,
      input_tokens,
      output_tokens,
      credits_used,
      source
    )
    VALUES (
      ${policy.organizationId}::uuid,
      ${resolveCreditUsageUserId(usage.ctx)}::uuid,
      ${usage.ctx.context.currentUser?.execution_id || usage.generationId || "managed-ai"},
      ${Math.max(0, Math.floor(usage.inputTokens || 0))},
      ${Math.max(0, Math.floor(usage.outputTokens || 0))},
      ${creditsCharged}::numeric,
      ${source}
    )
  `;

  const deduction: ManagedAICreditDeduction = {
    creditsRequested: credits,
    creditsCharged,
    source,
    remaining,
    monthlyCredits,
    purchasedCredits,
    previousTotal: roundCredits(Number(row.previous_total || 0)),
    platformEventId: null,
    idempotencyKey,
    idempotentReplay: false,
  };

  if (options.platformLedgerAvailable) {
    deduction.platformEventId = await commitPlatformCreditEvent(
      tx,
      policy,
      idempotencyKey,
      deduction,
      monthlyDeduct,
      purchasedDeduct,
    );
  }

  return deduction;
}
