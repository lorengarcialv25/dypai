import { afterEach, describe, expect, it, mock } from "bun:test";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText } from "ai";
import { createOpenRouterStreamAccounting } from "../ai/stream-usage";
import { fetchOpenRouterGenerationCostUsd, extractOpenRouterCostUsd } from "../ai/managed";
import { getSettings } from "../../../core/config";

const originalFetch = globalThis.fetch;
const settings = getSettings();
const originalKey = settings.OPENROUTER_API_KEY;
afterEach(() => { globalThis.fetch = originalFetch; settings.OPENROUTER_API_KEY = originalKey; });

describe("OpenRouter streaming cost", () => {
  it("preserves the wire cost stripped by the installed adapter without leaking raw frames to UI", async () => {
    const accounting = createOpenRouterStreamAccounting();
    const lookup = mock(async () => { throw new Error("Must not query generation when cost is on the wire"); });
    const provider = createOpenAI({ apiKey: "synthetic", fetch: Object.assign(async () => {
      const frames = [
        { id: "gen-wire", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] },
        { id: "gen-wire", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, cost: 0.00123 } },
      ];
      return new Response(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    }, { preconnect: () => {} }) });
    let billing: any;
    let normalizedCost: number | undefined;
    const result = streamText({ model: provider.chat("google/gemini-3.8-flash"), prompt: "Synthetic", includeRawChunks: true,
      onChunk: ({ chunk }) => { if (chunk.type === "raw") accounting.observe(chunk.rawValue); },
      onFinish: async event => { normalizedCost = extractOpenRouterCostUsd(event); billing = await accounting.resolve(event, lookup); },
    });
    const ui = await result.toUIMessageStreamResponse().text();
    expect(normalizedCost).toBe(0); // Regression proof: original extraction loses cost.
    expect(billing).toEqual({ generationId: "gen-wire", costUsd: 0.00123 });
    expect(lookup).not.toHaveBeenCalled();
    expect(ui).toContain('"delta":"OK"');
    expect(ui).not.toContain('"raw"');
    expect(ui).not.toContain('"cost"');
    expect(ui).not.toContain("0.00123");
  });

  it("deduplicates cumulative frames and sums tool-step generations, looking up only missing cost", async () => {
    const a = createOpenRouterStreamAccounting();
    a.observe({ id: "one", usage: { cost: 0.1 } });
    a.observe({ id: "one", usage: { cost: 0.1 } });
    a.observe({ id: "two" }); a.observe({ usage: { cost: 0.2 } });
    a.observe({ id: "three" });
    const lookup = mock(async (_id: string | undefined) => 0.3);
    const billed = await a.resolve({ steps: ["one", "two", "three"].map(id => ({ response: { id } })) }, lookup);
    expect(billed.costUsd).toBeCloseTo(0.6);
    expect(lookup.mock.calls).toEqual([["three"]]);
  });

  it("handles an aborted stream's captured generation even without event.response", async () => {
    const a = createOpenRouterStreamAccounting();a.observe({ id: "partial" });
    const lookup = mock(async () => 0.04);
    expect(await a.resolve({ steps: [] }, lookup)).toEqual({ generationId: "partial", costUsd: 0.04 });
  });

  it("treats explicit zero as zero and rejects malformed provider costs", async () => {
    const a = createOpenRouterStreamAccounting();
    a.observe({ id: "free", usage: { cost: 0 } });
    for (const cost of [null, -1, NaN, Infinity, "0.5"]) a.observe({ id: "bad", usage: { cost } });
    const lookup = mock(async (_id: string | undefined) => 0.02);
    expect((await a.resolve({}, lookup)).costUsd).toBe(0.02);
    expect(lookup.mock.calls).toEqual([["bad"]]);
  });

  it("uses parsed step costs for completed steps on abort without raw frames", async () => {
    const a = createOpenRouterStreamAccounting();const lookup = mock(async () => 9);
    expect(await a.resolve({ steps: [{ response: { id: "old" }, usage: { raw: { cost: 0.3 } } }] }, lookup)).toEqual({ generationId: "old", costUsd: 0.3 });
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("bounded generation cost fallback", () => {
  it("retries delayed 404 then records real cost", async () => {
    settings.OPENROUTER_API_KEY = "synthetic";let count = 0;
    globalThis.fetch = Object.assign(async (_: any, init: any) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return ++count === 1 ? new Response("not ready", { status: 404 }) : Response.json({ data: { total_cost: 0.002 } });
    }, { preconnect: () => {} });
    expect(await fetchOpenRouterGenerationCostUsd("gen-delay")).toBe(0.002);expect(count).toBe(2);
  });
  it("does not retry forbidden requests", async () => {
    settings.OPENROUTER_API_KEY = "synthetic";let count = 0;
    globalThis.fetch = Object.assign(async () => { count++;return new Response("denied", { status: 401 }); }, { preconnect: () => {} });
    expect(await fetchOpenRouterGenerationCostUsd("gen-denied")).toBe(0);expect(count).toBe(1);
  });
  it("bounds network failures to three attempts", async () => {
    settings.OPENROUTER_API_KEY = "synthetic";let count = 0;
    globalThis.fetch = Object.assign(async () => { count++;throw new Error("offline"); }, { preconnect: () => {} });
    expect(await fetchOpenRouterGenerationCostUsd("gen-offline")).toBe(0);expect(count).toBe(3);
  });
  it("aborts stalled generation lookups instead of hanging billing", async () => {
    settings.OPENROUTER_API_KEY = "synthetic";let count = 0;
    globalThis.fetch = Object.assign(async (_: any, init: any) => {
      count++;
      return new Promise<Response>((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    }, { preconnect: () => {} });
    const start = Date.now();
    expect(await fetchOpenRouterGenerationCostUsd("gen-stalled")).toBe(0);
    expect(count).toBe(3);expect(Date.now() - start).toBeLessThan(6500);
  }, 10000);
  it("accepts zero from provider and skips calls without generation ID", async () => {
    settings.OPENROUTER_API_KEY = "synthetic";const fetcher = mock(async () => Response.json({ data: { total_cost: 0 } }));
    globalThis.fetch = Object.assign(fetcher, { preconnect: () => {} });
    expect(await fetchOpenRouterGenerationCostUsd(undefined)).toBe(0);expect(fetcher).not.toHaveBeenCalled();
    expect(await fetchOpenRouterGenerationCostUsd("free")).toBe(0);expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
