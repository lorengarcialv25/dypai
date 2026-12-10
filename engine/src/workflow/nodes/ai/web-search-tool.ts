import { verticalAIOperation, VerticalAIRuntimeError } from "../../../core/vertical-ai-runtime";
import { jsonSchema } from "ai";
import type { NodeExecutionContext } from "../types";
import { getSettings } from "../../../core/config";
import {
  MANAGED_OPENROUTER_PROVIDER,
  recordManagedAIUsage,
} from "./managed";
import {
  DEFAULT_WEB_SEARCH_ENGINE,
  normalizeServerTools,
  resolveWebSearchEngine,
  WEB_SEARCH_MAX_RESULTS_LIMIT,
  type OpenRouterServerToolName,
  type WebSearchEngine,
} from "./server-tools";
import { fetchWebPageText, managedWebSearch } from "./web-search-backend";

export const WEB_SEARCH_TOOL_NAME = "web_search";
export const WEB_FETCH_TOOL_NAME = "web_fetch";

export interface WebSearchToolOptions {
  engine?: string;
  maxResults?: number;
}

const DEFAULT_WEB_SEARCH_MAX_RESULTS = 8;

export function isWebSearchFlagEnabled(value: unknown): boolean {
  return value === true || value === "true";
}

export function resolveWebSearchEnabled(
  webSearch: unknown,
  serverTools: unknown,
): boolean {
  if (isWebSearchFlagEnabled(webSearch)) return true;
  const normalized = normalizeServerTools(serverTools);
  return normalized.includes("web_search") || normalized.includes("web_fetch");
}

export function stripLegacyWebServerTools(
  tools: OpenRouterServerToolName[],
): OpenRouterServerToolName[] {
  return tools.filter((tool) => tool !== "web_search" && tool !== "web_fetch");
}

function clampMaxResults(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_WEB_SEARCH_MAX_RESULTS;
  return Math.min(parsed, WEB_SEARCH_MAX_RESULTS_LIMIT);
}

function webSearchCreditsPerCall(): number {
  const credits = Number(getSettings().DYPAI_WEB_SEARCH_CREDITS_PER_CALL);
  if (!Number.isFinite(credits) || credits <= 0) return 0.05;
  return credits;
}

function referenceWebSearchCostUsd(credits: number): number {
  const rate = Number(getSettings().AI_CREDIT_TARGET_PROVIDER_COST_USD);
  const target = Number.isFinite(rate) && rate > 0 ? rate : 0.13;
  return credits * target;
}

async function chargeManagedWebSearchCredits(ctx: NodeExecutionContext): Promise<void> {
  const credits = webSearchCreditsPerCall();
  const openrouterCostUsd = referenceWebSearchCostUsd(credits);
  await recordManagedAIUsage({
    provider: MANAGED_OPENROUTER_PROVIDER,
    model: "dypai/web_search",
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    openrouterCostUsd,
    creditsOverride: credits,
    outputMode: "text",
    ctx,
  });
}

function buildWebSearchInputSchema() {
  return {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Consulta de búsqueda en lenguaje natural.",
      },
      max_results: {
        type: "number",
        description: `Número máximo de resultados (1-${WEB_SEARCH_MAX_RESULTS_LIMIT}).`,
      },
    },
    required: ["query"],
  };
}

function buildWebFetchInputSchema() {
  return {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "URL http/https a leer en profundidad.",
      },
    },
    required: ["url"],
  };
}

function buildWebSearchDescription(engine: WebSearchEngine): string {
  return (
    "Busca información actual en internet (DYPAI Managed — se descuentan AI Credits). " +
    `Motor de plataforma: ${engine}. Devuelve título, URL y snippet de cada resultado. ` +
    "Cita siempre la URL de cada dato relevante."
  );
}

export function buildWebSearchAITools(
  options: WebSearchToolOptions,
  ctx: NodeExecutionContext,
  timeoutSeconds: number,
): Record<string, any> {
  const engine = resolveWebSearchEngine(options.engine ?? DEFAULT_WEB_SEARCH_ENGINE);
  const defaultMaxResults = clampMaxResults(options.maxResults);

  const withTimeout = async <T>(toolName: string, fn: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Tool '${toolName}' excedió el tiempo máximo (${timeoutSeconds}s).`)),
        timeoutSeconds * 1000,
      );
    });

    try {
      return await Promise.race([fn(), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    [WEB_SEARCH_TOOL_NAME]: {
      description: buildWebSearchDescription(engine),
      inputSchema: jsonSchema(buildWebSearchInputSchema()),
      execute: async (args: Record<string, unknown>) => {
        const query = String(args.query || "").trim();
        if (!query) {
          return { ok: false, tool: WEB_SEARCH_TOOL_NAME, error: "query is required" };
        }

        const maxResults = clampMaxResults(args.max_results ?? defaultMaxResults);

        try {
          const payload = await withTimeout(WEB_SEARCH_TOOL_NAME, async () => {
            const { provider, results } = await verticalAIOperation(ctx, 'dypai/web_search', JSON.stringify({query, maxResults}),
              quote => {if (quote.kind !== 'search' || !quote.fixed_request_usd || quote.fixed_request_usd <= 0
                || Buffer.byteLength(query) > quote.max_input_bytes || quote.provider !== getSettings().DYPAI_WEB_SEARCH_PROVIDER)
                throw new VerticalAIRuntimeError('unsupported_cost_bound');return quote.fixed_request_usd;},
              () => managedWebSearch(query, maxResults), (_value, quote) => quote.fixed_request_usd ?? null);
            await chargeManagedWebSearchCredits(ctx);
            return {
              ok: true,
              tool: WEB_SEARCH_TOOL_NAME,
              query,
              provider,
              engine,
              result_count: results.length,
              results,
            };
          });
          return payload;
        } catch (error: any) {
          return {
            ok: false,
            tool: WEB_SEARCH_TOOL_NAME,
            query,
            error: error?.message || String(error),
          };
        }
      },
    },
    [WEB_FETCH_TOOL_NAME]: {
      description:
        "Lee el contenido de una URL concreta (página de precios, docs, competidor). " +
        "No consume créditos extra — úsala tras web_search para profundizar.",
      inputSchema: jsonSchema(buildWebFetchInputSchema()),
      execute: async (args: Record<string, unknown>) => {
        const url = String(args.url || "").trim();
        if (!url) {
          return { ok: false, tool: WEB_FETCH_TOOL_NAME, error: "url is required" };
        }

        try {
          const content = await withTimeout(WEB_FETCH_TOOL_NAME, () => fetchWebPageText(url));
          return {
            ok: true,
            tool: WEB_FETCH_TOOL_NAME,
            url,
            content,
          };
        } catch (error: any) {
          return {
            ok: false,
            tool: WEB_FETCH_TOOL_NAME,
            url,
            error: error?.message || String(error),
          };
        }
      },
    },
  };
}
