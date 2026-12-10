import { describe, it, expect } from "bun:test";
import {
  buildServerToolsPayload,
  makeServerToolsFetch,
  mergeServerToolsIntoRequestBody,
  normalizeServerTools,
} from "../ai/server-tools";

describe("OpenRouter server tools helpers", () => {
  it("normalizes and deduplicates server tool names", () => {
    expect(normalizeServerTools(["web_search", "datetime", "web_search", "unknown"]))
      .toEqual(["web_search", "datetime"]);
  });

  it("builds OpenRouter server tool payloads", () => {
    expect(buildServerToolsPayload(["web_search", "datetime"])).toEqual([
      {
        type: "openrouter:web_search",
        parameters: { engine: "auto" },
      },
      { type: "openrouter:datetime" },
    ]);
  });

  it("applies a custom web search engine and max_results", () => {
    expect(
      buildServerToolsPayload(["web_search"], {
        webSearch: { engine: "perplexity", max_results: 8 },
      }),
    ).toEqual([
      {
        type: "openrouter:web_search",
        parameters: { engine: "perplexity", max_results: 8 },
      },
    ]);
  });

  it("falls back to auto for invalid engines and ignores out-of-range max_results", () => {
    expect(
      buildServerToolsPayload(["web_search"], {
        webSearch: { engine: "brave", max_results: 999 },
      }),
    ).toEqual([
      {
        type: "openrouter:web_search",
        parameters: { engine: "auto" },
      },
    ]);
  });

  it("merges server tools before existing function tools", () => {
    const merged = mergeServerToolsIntoRequestBody(
      {
        model: "openai/gpt-4o-mini",
        tools: [{ type: "function", function: { name: "list_tasks" } }],
      },
      [{ type: "openrouter:datetime" }],
    );

    expect(merged.tools).toEqual([
      { type: "openrouter:datetime" },
      { type: "function", function: { name: "list_tasks" } },
    ]);
  });

  it("injects server tools into fetch request bodies", async () => {
    let capturedBody = "";

    const baseFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = String(init?.body || "");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const wrappedFetch = makeServerToolsFetch(baseFetch, [
      { type: "openrouter:web_search", parameters: { engine: "auto" } },
    ]);

    await wrappedFetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "hola" }],
        tools: [{ type: "function", function: { name: "list_tasks" } }],
      }),
    });

    const parsed = JSON.parse(capturedBody);
    expect(parsed.tools[0]).toEqual({
      type: "openrouter:web_search",
      parameters: { engine: "auto" },
    });
    expect(parsed.tools[1]).toEqual({
      type: "function",
      function: { name: "list_tasks" },
    });
  });
});
