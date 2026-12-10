export const OPENROUTER_SERVER_TOOL_IDS = {
  web_search: "openrouter:web_search",
  datetime: "openrouter:datetime",
  web_fetch: "openrouter:web_fetch",
  image_generation: "openrouter:image_generation",
} as const;

export type OpenRouterServerToolName = keyof typeof OPENROUTER_SERVER_TOOL_IDS;

export const ALL_OPENROUTER_SERVER_TOOL_NAMES = Object.keys(
  OPENROUTER_SERVER_TOOL_IDS,
) as OpenRouterServerToolName[];

export const OPENROUTER_SERVER_TOOL_OPTIONS = ALL_OPENROUTER_SERVER_TOOL_NAMES
  .filter((value) => value !== "web_search" && value !== "web_fetch")
  .map((value) => ({
    name: value
      .split("_")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" "),
    value,
  }));

export interface OpenRouterServerToolPayload {
  type: string;
  parameters?: Record<string, unknown>;
}

export const VALID_WEB_SEARCH_ENGINES = [
  "auto",
  "native",
  "exa",
  "firecrawl",
  "parallel",
  "perplexity",
] as const;

export type WebSearchEngine = (typeof VALID_WEB_SEARCH_ENGINES)[number];

export const DEFAULT_WEB_SEARCH_ENGINE: WebSearchEngine = "auto";

export const WEB_SEARCH_ENGINE_OPTIONS = VALID_WEB_SEARCH_ENGINES.map((value) => ({
  name: value.charAt(0).toUpperCase() + value.slice(1),
  value,
}));

export const WEB_SEARCH_MAX_RESULTS_LIMIT = 25;

export function isValidWebSearchEngine(engine: unknown): engine is WebSearchEngine {
  return (
    typeof engine === "string"
    && (VALID_WEB_SEARCH_ENGINES as readonly string[]).includes(engine)
  );
}

export function resolveWebSearchEngine(engine: unknown): WebSearchEngine {
  return isValidWebSearchEngine(engine) ? engine : DEFAULT_WEB_SEARCH_ENGINE;
}

export interface WebSearchServerToolOptions {
  engine?: string;
  max_results?: number;
}

const normalizeStringList = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry || "").trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.map((entry) => String(entry || "").trim()).filter(Boolean);
      }
    } catch {
      return value.split(",").map((entry) => entry.trim()).filter(Boolean);
    }
  }
  return [];
};

export function normalizeServerTools(selected: unknown): OpenRouterServerToolName[] {
  const allowed = new Set<string>(ALL_OPENROUTER_SERVER_TOOL_NAMES);
  const normalized: OpenRouterServerToolName[] = [];

  for (const entry of normalizeStringList(selected)) {
    if (!allowed.has(entry)) continue;
    const tool = entry as OpenRouterServerToolName;
    if (!normalized.includes(tool)) {
      normalized.push(tool);
    }
  }

  return normalized;
}

export function buildServerToolsPayload(
  selected: OpenRouterServerToolName[],
  opts?: { webSearch?: WebSearchServerToolOptions },
): OpenRouterServerToolPayload[] {
  return selected.map((tool) => {
    if (tool === "web_search") {
      const maxResults = Number(opts?.webSearch?.max_results);
      const hasMaxResults =
        Number.isInteger(maxResults)
        && maxResults > 0
        && maxResults <= WEB_SEARCH_MAX_RESULTS_LIMIT;

      return {
        type: OPENROUTER_SERVER_TOOL_IDS.web_search,
        parameters: {
          engine: resolveWebSearchEngine(opts?.webSearch?.engine),
          ...(hasMaxResults ? { max_results: maxResults } : {}),
        },
      };
    }

    return { type: OPENROUTER_SERVER_TOOL_IDS[tool] };
  });
}

export function mergeServerToolsIntoRequestBody(
  body: Record<string, unknown>,
  serverTools: OpenRouterServerToolPayload[],
): Record<string, unknown> {
  if (serverTools.length === 0) return body;

  const existingTools = Array.isArray(body.tools) ? body.tools : [];
  return {
    ...body,
    tools: [...serverTools, ...existingTools],
  };
}

export function makeServerToolsFetch(
  baseFetch: typeof fetch,
  serverTools: OpenRouterServerToolPayload[],
): typeof fetch {
  if (serverTools.length === 0) return baseFetch;

  return async (input, init) => {
    if (!init?.body || typeof init.body !== "string") {
      return baseFetch(input, init);
    }

    try {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      const mergedBody = mergeServerToolsIntoRequestBody(body, serverTools);
      return baseFetch(input, {
        ...init,
        body: JSON.stringify(mergedBody),
      });
    } catch {
      return baseFetch(input, init);
    }
  };
}
