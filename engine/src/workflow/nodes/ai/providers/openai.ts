import type { AIProvider, ProviderRequest, ProviderResponse, ModelInfo } from "./base";
import { fetchJsonWithRetry } from "./request";

const EXCLUDE_PATTERNS = [
  /^(babbage|davinci|dall-e|tts|whisper|sora|omni-moderation|computer-use)/,
  /embedding/i, /realtime/i, /instruct/i, /audio/i,
];

export class OpenAIProvider implements AIProvider {
  id = "openai";

  async listModels(apiKey: string): Promise<ModelInfo[]> {
    const data = await fetchJsonWithRetry("https://api.openai.com/v1/models", {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (data.error) throw new Error(`OpenAI Error: ${data.error.message}`);

    return data.data
      .filter((m: any) => !EXCLUDE_PATTERNS.some(p => p.test(m.id)))
      .map((m: any) => ({ id: m.id, name: m.id, created: m.created }))
      .sort((a: ModelInfo, b: ModelInfo) => (b.created || 0) - (a.created || 0));
  }

  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    const data = await fetchJsonWithRetry("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages.map((m) => ({
          role: m.role,
          content: m.content || "", // OpenAI requiere content incluso si es vacío cuando hay tool_calls
          tool_calls: m.tool_calls,
          tool_call_id: m.tool_call_id,
          name: m.name,
        })),
        temperature: request.temperature,
        max_tokens: request.maxTokens,
        tools: request.tools,
      }),
    });
    if (data.error) throw new Error(`OpenAI Error: ${data.error.message}`);

    return {
      content: data.choices[0].message.content,
      tool_calls: data.choices[0].message.tool_calls,
      usage: {
        prompt_tokens: data.usage?.prompt_tokens || 0,
        completion_tokens: data.usage?.completion_tokens || 0,
        total_tokens: data.usage?.total_tokens || 0,
      },
    };
  }
}
