/** A content part in a multimodal message */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; image: string }       // URL or base64 data URI
  | { type: "file"; data: string; mimeType?: string; mediaType?: string };  // base64 + mime

/** Message content: plain string or array of multimodal parts */
export type MessageContent = string | ContentPart[];

export interface AIAgentInput {
  provider: "openai" | "anthropic" | "gemini" | "openrouter";
  model: string;
  system_prompt?: string;
  /** Single user message (simple mode) */
  prompt?: string;
  /** Full conversation history (chat mode). Takes priority over prompt.
   *  Each message content can be a string or an array of content parts for multimodal. */
  messages?: Array<{ role: "user" | "assistant"; content: MessageContent }>;
  temperature?: number;
  max_output_tokens?: number;
  max_iterations?: number;
  credential_id?: string;
  tool_ids?: string[];
  tool_timeout?: number;
  inject_temporal_context?: boolean;
  temporal_timezone?: string;
  server_tools?: string[];
  web_search?: boolean;
  web_search_engine?: string;
  web_search_max_results?: number;
  knowledge?: string[];
}

export interface AIAgentOutput {
  content: string | null;
  object?: unknown;
  messages: any[];
  steps?: Array<{
    step: number;
    type: string;
    tools?: string[];
    tokens?: number;
  }>;
  session_id?: string;
  memory_mode?: "none" | "session" | "user";
  output_mode?: "structured" | "text";
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  managed_ai_billing?: {
    openrouter_cost_usd: number;
    charged_usd: number;
    included_applied_usd: number;
    billable_usd: number;
    ai_credits_charged?: number;
    ai_credit_public_value_usd?: number;
    ai_credit_target_provider_cost_usd?: number;
    ai_credit_source?: string;
    ai_credits_remaining?: number | null;
  };
}
