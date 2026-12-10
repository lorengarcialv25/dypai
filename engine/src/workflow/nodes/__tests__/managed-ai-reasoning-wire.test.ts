import { describe, expect, it } from "bun:test";
import { createOpenAI } from "@ai-sdk/openai";
import { generateObject, generateText, streamText } from "ai";
import { z } from "zod";
import { managedAIProviderOptions } from "../ai/managed";

// Exercise the installed adapter, not only our helper: OpenRouter receives the
// real model ID and a distinct reasoning_effort in all three execution modes.
describe("Managed AI alias reasoning on the wire", () => {
  const model = "google/gemini-3.8-flash";
  const config = `fast@${model}=low,balanced@${model}=medium`;
  for (const mode of ["text", "object", "stream"] as const) {
    for (const [alias, effort] of [["fast", "low"], ["balanced", "medium"]]) {
      it(`${mode}: ${alias} sends ${effort}`, async () => {
        const requests: any[] = [];
        const provider = createOpenAI({
          apiKey: "test-only-not-a-secret",
          baseURL: "https://openrouter.invalid/api/v1",
          fetch: Object.assign(async (...[_url, init]: Parameters<typeof fetch>) => {
            const body = JSON.parse(String(init?.body));
            requests.push(body);
            if (body.stream) {
              const chunks = [
                { id: "test", object: "chat.completion.chunk", created: 1, model,
                  choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
                { id: "test", object: "chat.completion.chunk", created: 1, model,
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
              ];
              return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
                headers: { "content-type": "text/event-stream" },
              });
            }
            return Response.json({ id: "test", object: "chat.completion", created: 1, model,
              choices: [{ index: 0, message: { role: "assistant", content: mode === "object" ? '{"ok":true}' : "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            });
          }, { preconnect: () => {} }),
        });
        const options = { model: provider.chat(model), prompt: "Synthetic test", maxRetries: 0,
          providerOptions: managedAIProviderOptions(model, config, alias, { fast: model, balanced: model }) };
        if (mode === "object") {
          expect((await generateObject({ ...options, schema: z.object({ ok: z.boolean() }) })).object.ok).toBe(true);
        } else if (mode === "stream") {
          expect(await streamText(options).text).toBe("ok");
        } else {
          expect((await generateText(options)).text).toBe("ok");
        }
        expect(requests).toHaveLength(1);
        expect(requests[0].model).toBe(model);
        expect(requests[0].reasoning_effort).toBe(effort);
      });
    }
  }
});
