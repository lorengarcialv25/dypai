import type { AIProvider, ProviderRequest, ProviderResponse, ModelInfo } from "./base";
import { fetchJsonWithRetry, removeAdditionalPropertiesDeep } from "./request";

export class GeminiProvider implements AIProvider {
  id = "gemini";

  async listModels(apiKey: string): Promise<ModelInfo[]> {
    const data = await fetchJsonWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${apiKey}`,
      { method: "GET" },
    );
    if (data.error) throw new Error(`Gemini Error: ${data.error.message}`);

    return (data.models || [])
      .filter((m: any) => !/(embedding|aqa|imagen|veo|tts)/i.test(m.name))
      .map((m: any) => ({
        id: m.name.replace("models/", ""),
        name: m.displayName || m.name.replace("models/", ""),
      }));
  }

  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    const contents = request.messages
      .filter((m) => m.role !== "system")
      .map((m) => {
        if (m.role === "tool") {
          let parsed: any = m.content;
          if (typeof parsed === "string") {
            try {
              parsed = JSON.parse(parsed);
            } catch {
              parsed = { result: parsed };
            }
          }
          if (parsed === null || parsed === undefined || typeof parsed !== "object") {
            parsed = { result: parsed };
          }

          return {
            role: "tool",
            parts: [{
              functionResponse: {
                id: m.tool_call_id,
                name: m.name,
                response: { result: parsed },
              }
            }],
          };
        }

        // Gemini usa "model" en lugar de "assistant"
        return {
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "") }],
        };
      });

    const body = {
      contents,
      systemInstruction: request.messages.find((m) => m.role === "system")
        ? { parts: [{ text: request.messages.find((m) => m.role === "system")?.content || "" }] }
        : undefined,
      generationConfig: {
        temperature: request.temperature,
        maxOutputTokens: request.maxTokens,
      },
      tools: request.tools
        ? [{
            // Mantener el shape que usa n8n para Gemini
            functionDeclarations: request.tools.map((t) => ({
              name: t.function.name,
              description: t.function.description,
              parameters: removeAdditionalPropertiesDeep(t.function.parameters),
            })),
          }]
        : undefined,
    };

    const data = await fetchJsonWithRetry(`https://generativelanguage.googleapis.com/v1beta/models/${request.model}:generateContent?key=${request.apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (data.error) throw new Error(`Gemini Error: ${data.error.message}`);

    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const textPart = parts.find((p: any) => typeof p?.text === "string");
    const functionCallParts = parts.filter((p: any) => p?.functionCall);

    const toolCalls = functionCallParts.length > 0
      ? functionCallParts.map((p: any) => ({
          id: p.functionCall.id || p.functionCall.callId || Math.random().toString(36).substring(7),
          type: "function" as const,
          function: {
            name: p.functionCall.name,
            arguments: JSON.stringify(p.functionCall.args || {})
          }
        }))
      : undefined;

    return {
      content: textPart?.text || null,
      tool_calls: toolCalls,
      usage: {
        prompt_tokens: data.usageMetadata?.promptTokenCount || 0,
        completion_tokens: data.usageMetadata?.candidatesTokenCount || 0,
        total_tokens: data.usageMetadata?.totalTokenCount || 0,
      },
    };
  }
}
