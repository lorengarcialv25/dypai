export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: any;
  tool_calls?: any;
  tool_call_id?: string;
  name?: string;
}

export interface ProviderRequest {
  model: string;
  messages: ProviderMessage[];
  temperature?: number;
  maxTokens?: number;
  apiKey: string;
  tools?: any[]; // Herramientas en formato JSON Schema (OpenAI/Anthropic style)
}

export interface ProviderResponse {
  content: string | null;
  tool_calls?: ToolCall[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string; // JSON string
  };
}

export interface ModelInfo {
  id: string;
  name: string;
  created?: number;
}

export interface AIProvider {
  id: string;
  execute(request: ProviderRequest): Promise<ProviderResponse>;
  listModels(apiKey: string): Promise<ModelInfo[]>;
}
