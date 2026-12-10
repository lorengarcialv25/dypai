import type { AIProvider, ProviderRequest, ProviderResponse, ModelInfo } from "./base";
import { fetchJsonWithRetry } from "./request";

export class AnthropicProvider implements AIProvider {
  id = "anthropic";

  async listModels(apiKey: string): Promise<ModelInfo[]> {
    const data = await fetchJsonWithRetry("https://api.anthropic.com/v1/models", {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
    });
    if (data.error) throw new Error(`Anthropic Error: ${data.error.message}`);

    return (data.data || [])
      .map((m: any) => ({
        id: m.id,
        name: m.display_name || m.id,
        created: m.created_at ? new Date(m.created_at).getTime() / 1000 : undefined,
      }))
      .sort((a: ModelInfo, b: ModelInfo) => (b.created || 0) - (a.created || 0));
  }

  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    // Anthropic separa el system prompt de los mensajes
    const systemMessage = request.messages.find(m => m.role === "system");
    const otherMessages = request.messages.filter(m => m.role !== "system");

    const data = await fetchJsonWithRetry("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": request.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: request.model,
        system: systemMessage?.content,
        messages: otherMessages.map((m) => {
          if (m.role === "tool") {
            return {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: m.tool_call_id,
                  content: m.content,
                }
              ]
            };
          }
          if (m.role === "assistant" && m.tool_calls) {
            return {
              role: "assistant",
              content: [
                { type: "text", text: m.content || "" },
                ...m.tool_calls.map((tc: any) => ({
                  type: "tool_use",
                  id: tc.id,
                  name: tc.function.name,
                  input: JSON.parse(tc.function.arguments)
                }))
              ]
            };
          }
          return {
            role: m.role === "assistant" ? "assistant" : "user",
            content: m.content,
          };
        }),
        max_tokens: request.maxTokens || 4096,
        temperature: request.temperature,
        tools: request.tools?.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          input_schema: t.function.parameters
        }))
      }),
    });
    if (data.error) throw new Error(`Anthropic Error: ${data.error.message}`);

    const toolCalls = data.content
      .filter((c: any) => c.type === "tool_use")
      .map((c: any) => ({
        id: c.id,
        type: "function",
        function: {
          name: c.name,
          arguments: JSON.stringify(c.input)
        }
      }));

    const textContent = data.content
      .filter((c: any) => c.type === "text")
      .map((c: any) => c.text)
      .join("\n");

    return {
      content: textContent || null,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: {
        prompt_tokens: data.usage?.input_tokens || 0,
        completion_tokens: data.usage?.output_tokens || 0,
        total_tokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0),
      },
    };
  }
}
