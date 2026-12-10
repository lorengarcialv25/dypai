/**
 * Provider registry — used only for listModels (frontend model picker).
 * Agent execution uses Vercel AI SDK directly (see agent.ts).
 */
import { OpenAIProvider } from "./openai";
import { AnthropicProvider } from "./anthropic";
import { GeminiProvider } from "./gemini";
import type { ModelInfo } from "./base";

const providers: Record<string, { listModels: (apiKey: string) => Promise<ModelInfo[]> }> = {
  openai: new OpenAIProvider(),
  anthropic: new AnthropicProvider(),
  gemini: new GeminiProvider(),
};

export const listModels = async (providerId: string, apiKey: string): Promise<ModelInfo[]> => {
  const provider = providers[providerId];
  if (!provider) throw new Error(`Proveedor de IA no soportado: ${providerId}`);
  return provider.listModels(apiKey);
};

export type { ModelInfo } from "./base";
