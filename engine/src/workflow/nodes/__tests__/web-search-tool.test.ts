import { describe, it, expect } from "bun:test";
import {
  buildWebSearchAITools,
  resolveWebSearchEnabled,
  stripLegacyWebServerTools,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "../ai/web-search-tool";

describe("web search helpers", () => {
  it("resolveWebSearchEnabled respects web_search flag", () => {
    expect(resolveWebSearchEnabled(true, [])).toBe(true);
    expect(resolveWebSearchEnabled(false, [])).toBe(false);
    expect(resolveWebSearchEnabled("true", [])).toBe(true);
  });

  it("resolveWebSearchEnabled accepts legacy server_tools", () => {
    expect(resolveWebSearchEnabled(false, ["web_search"])).toBe(true);
    expect(resolveWebSearchEnabled(false, ["web_fetch"])).toBe(true);
    expect(resolveWebSearchEnabled(false, ["datetime"])).toBe(false);
  });

  it("stripLegacyWebServerTools removes web tools only", () => {
    expect(stripLegacyWebServerTools(["web_search", "datetime", "web_fetch"]))
      .toEqual(["datetime"]);
  });

  it("buildWebSearchAITools exposes web_search and web_fetch", () => {
    const tools = buildWebSearchAITools({}, { context: { currentUser: {} } } as any, 5);
    expect(Object.keys(tools).sort()).toEqual([WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME]);
    expect(tools.web_search.description).toContain("DYPAI Managed");
    expect(tools.web_fetch.description).toContain("URL");
  });

  it("web_search execute rejects empty query", async () => {
    const tools = buildWebSearchAITools({}, { context: { currentUser: {} } } as any, 5);
    const result = await tools.web_search.execute({ query: "  " });
    expect(result.ok).toBe(false);
  });

  it("web_fetch rejects non-http protocols", async () => {
    const tools = buildWebSearchAITools({}, { context: { currentUser: {} } } as any, 5);
    const result = await tools.web_fetch.execute({ url: "ftp://example.com" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("http/https");
  });
});
