import { getSettings } from "../../../core/config";
import { assertSafeUrlTargetGuarded } from "../../../core/net-guard";

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchBackendConfig {
  provider: "tavily" | "brave";
  apiKey: string;
  baseUrl: string;
}

export interface WebSearchBackend {
  search(query: string, maxResults: number): Promise<WebSearchHit[]>;
}

function text(value: unknown, max = 500): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function compactHit(item: unknown): WebSearchHit | null {
  if (!isRecord(item)) return null;
  const title = text(item.title || item.name, 220);
  const url = text(item.url || item.link, 500);
  const snippet = text(item.description || item.snippet || item.content || item.body, 700);
  if (!title || !url) return null;
  return { title, url, snippet };
}

export function resolveManagedWebSearchBackendConfig(): WebSearchBackendConfig | null {
  const settings = getSettings();
  const provider = settings.DYPAI_WEB_SEARCH_PROVIDER === "brave" ? "brave" : "tavily";

  if (provider === "brave") {
    const apiKey = settings.DYPAI_BRAVE_SEARCH_API_KEY || "";
    if (!apiKey) return null;
    return {
      provider: "brave",
      apiKey,
      baseUrl: settings.DYPAI_BRAVE_SEARCH_BASE_URL.replace(/\/$/, ""),
    };
  }

  const apiKey = settings.DYPAI_WEB_SEARCH_API_KEY || "";
  if (!apiKey) return null;
  return {
    provider: "tavily",
    apiKey,
    baseUrl: settings.DYPAI_WEB_SEARCH_BASE_URL.replace(/\/$/, ""),
  };
}

async function tavilySearch(
  config: WebSearchBackendConfig,
  query: string,
  maxResults: number,
): Promise<WebSearchHit[]> {
  const response = await fetch(`${config.baseUrl}/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      api_key: config.apiKey,
      query,
      max_results: Math.min(Math.max(maxResults, 1), 25),
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false,
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Tavily search HTTP ${response.status}: ${body.slice(0, 300)}`);
  }

  const body = await response.json().catch(() => null);
  const results = isRecord(body) && Array.isArray(body.results) ? body.results : [];
  return results.map(compactHit).filter((item): item is WebSearchHit => Boolean(item));
}

async function braveSearch(
  config: WebSearchBackendConfig,
  query: string,
  maxResults: number,
): Promise<WebSearchHit[]> {
  const url = new URL(`${config.baseUrl}/web/search`);
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(Math.min(Math.max(maxResults, 1), 25)));
  url.searchParams.set("result_filter", "web");

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": config.apiKey,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Brave search HTTP ${response.status}: ${body.slice(0, 300)}`);
  }

  const body = await response.json().catch(() => null);
  const results = isRecord(body) && isRecord(body.web) && Array.isArray(body.web.results)
    ? body.web.results
    : [];
  return results.map(compactHit).filter((item): item is WebSearchHit => Boolean(item));
}

export function createManagedWebSearchBackend(
  config: WebSearchBackendConfig,
): WebSearchBackend {
  return {
    search: (query, maxResults) => (
      config.provider === "brave"
        ? braveSearch(config, query, maxResults)
        : tavilySearch(config, query, maxResults)
    ),
  };
}

export async function managedWebSearch(
  query: string,
  maxResults: number,
): Promise<{ provider: string; results: WebSearchHit[] }> {
  const config = resolveManagedWebSearchBackendConfig();
  if (!config) {
    throw new Error(
      "DYPAI web search no está configurado en la plataforma. Contacta con soporte.",
    );
  }

  const backend = createManagedWebSearchBackend(config);
  const results = await backend.search(query, maxResults);
  return { provider: config.provider, results };
}

const HTML_TAG_RE = /<[^>]+>/g;
const WEB_FETCH_MAX_REDIRECTS = 5;

export async function fetchWebPageText(url: string, maxChars = 12_000): Promise<string> {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Solo se permiten URLs http/https.");
  }

  // The URL is chosen by a model reading tenant / end-user text. Internal
  // targets are refused, and redirects are followed by hand so every hop is
  // checked (a public page must not be able to bounce the fetch inside).
  const signal = AbortSignal.timeout(15_000);
  let currentUrl = parsed;
  let response: Response;
  for (let hop = 0; ; hop++) {
    if (!["http:", "https:"].includes(currentUrl.protocol)) {
      throw new Error("Solo se permiten URLs http/https.");
    }
    await assertSafeUrlTargetGuarded(currentUrl, "ai.web_fetch");
    response = await fetch(currentUrl.toString(), {
      headers: {
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        "User-Agent": "DYPAI-WebFetch/1.0",
      },
      signal,
      redirect: "manual",
    });
    const location = response.headers.get("location");
    if (!(response.status >= 300 && response.status < 400 && location)) break;
    if (hop >= WEB_FETCH_MAX_REDIRECTS) throw new Error(`Demasiadas redirecciones al obtener ${url}`);
    currentUrl = new URL(location, currentUrl);
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} al obtener ${url}`);
  }

  const contentType = response.headers.get("content-type") || "";
  const raw = await response.text();
  const textBody = contentType.includes("html")
    ? raw.replace(HTML_TAG_RE, " ").replace(/\s+/g, " ").trim()
    : raw.trim();

  return textBody.slice(0, maxChars);
}
