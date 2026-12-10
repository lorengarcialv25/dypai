import { isVerticalAIProject } from "../../../core/vertical-ai-runtime";
/**
 * Streaming agent execution using Vercel AI SDK's streamText.
 *
 * Returns a Vercel AI SDK UI Message Stream response for real-time token streaming.
 * Supports: messages (chat mode), memory (load/save), tools, and onFinish callback.
 *
 * The stream is consumed directly by Hono as an SSE response — it does NOT go
 * through BullMQ workers. Streaming always executes inline in the engine process.
 */

import { streamText, jsonSchema, stepCountIs } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { Sql } from "postgres";
import type { NodeExecutionContext } from "../types";
import {
  resolveToolEndpoints,
  executeToolWorkflow,
  type ToolEndpoint,
} from "./tools";
import { loadMemory, saveToMemory, type MemoryConfig, type MemoryMode } from "./memory";
import { logger } from "../../../core/logger";
import {
  MANAGED_OPENROUTER_PROVIDER,
  clampManagedMaxOutputTokens,
  enforceManagedAIPolicy,
  enforceManagedServerToolsPolicy,
  getManagedAIPolicy,
  getOpenRouterModel,
  isManagedAIProvider,
  managedAIProviderOptions,
  recordManagedAIUsage,
  resolveManagedAIApiKey,
  resolveManagedModel,
} from "./managed";
import { createOpenRouterStreamAccounting } from "./stream-usage";
import { resolveEffectiveSystemPrompt } from "./temporal";
import {
  buildServerToolsPayload,
  DEFAULT_WEB_SEARCH_ENGINE,
  normalizeServerTools,
  type OpenRouterServerToolPayload,
} from "./server-tools";
import {
  buildKnowledgeAITools,
  knowledgeUnavailableError,
  normalizeKnowledgeTables,
} from "./knowledge";
import {
  buildWebSearchAITools,
  resolveWebSearchEnabled,
  stripLegacyWebServerTools,
} from "./web-search-tool";

// ─── Provider factory ────────────────────────────────────────────────

function getModel(
  providerId: string,
  model: string,
  apiKey: string,
  serverTools: OpenRouterServerToolPayload[] = [],
  ctx?: NodeExecutionContext,
) {
  switch (providerId) {
    case MANAGED_OPENROUTER_PROVIDER:
      return getOpenRouterModel(model, apiKey, serverTools, ctx);
    case "openai":
      return createOpenAI({ apiKey })(model);
    case "anthropic":
      return createAnthropic({ apiKey })(model);
    case "gemini":
      return createGoogleGenerativeAI({ apiKey })(model);
    default:
      throw new Error(`Unsupported AI provider: ${providerId}`);
  }
}

function sumStepUsage(steps: any[] | undefined) {
  return (steps || []).reduce(
    (total, step) => ({
      inputTokens: total.inputTokens + Number(step?.usage?.inputTokens || 0),
      outputTokens: total.outputTokens + Number(step?.usage?.outputTokens || 0),
      totalTokens: total.totalTokens + Number(step?.usage?.totalTokens || 0),
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  );
}

// ─── Types ───────────────────────────────────────────────────────────

export interface StreamAgentParams {
  /** Agent node parameters (from the endpoint's workflow_code) */
  agentParams: Record<string, any>;
  /** Resolved credentials (decrypted API key) */
  credentials: Record<string, any>;
  /** SQL connection to the project DB */
  sql: Sql;
  /** Current user context */
  currentUser: Record<string, any>;
  /** Input data from the HTTP request */
  data: Record<string, any>;
  /** Full node execution context (for tool execution) */
  ctx: NodeExecutionContext;
}

// ─── Content converter ───────────────────────────────────────────────

function toSDKContent(content: any): any {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map((part: any) => {
    switch (part.type) {
      case "text": return { type: "text" as const, text: part.text };
      case "image": return { type: "image" as const, image: part.image };
      case "file": return { type: "file" as const, data: part.data, mediaType: part.mediaType || part.mimeType };
      default: return { type: "text" as const, text: JSON.stringify(part) };
    }
  });
}

// ─── Main streaming function ─────────────────────────────────────────

/**
 * Execute an agent with streaming, returning an AI SDK UI Message Stream response.
 *
 * The caller (Hono route handler) forwards the Response so the protocol headers
 * from the AI SDK are preserved.
 */
export async function createAgentStream(params: StreamAgentParams): Promise<Response> {
  const {
    agentParams,
    credentials,
    sql,
    currentUser,
    data,
    ctx,
  } = params;

  const {
    provider: providerId = "openai",
    model = "gpt-4o",
    system_prompt,
    prompt,
    messages: inputMessages,
    max_iterations = 5,
    temperature = 0.7,
    max_output_tokens,
    tool_ids: toolIdsRaw = [],
    tool_timeout = 30,
    memory_mode = "none",
    session_id,
    memory_window = 20,
    memory_max_tokens = 4000,
    inject_temporal_context = true,
    temporal_timezone = "Europe/Madrid",
    server_tools: serverToolsRaw = [],
    web_search: webSearchRaw = false,
    web_search_engine = DEFAULT_WEB_SEARCH_ENGINE,
    web_search_max_results,
    knowledge: knowledgeRaw = [],
  } = agentParams;

  const normalizedServerTools = normalizeServerTools(serverToolsRaw);
  const webSearchEnabled = resolveWebSearchEnabled(webSearchRaw, normalizedServerTools);
  const openRouterServerTools = isManagedAIProvider(providerId)
    ? stripLegacyWebServerTools(normalizedServerTools)
    : [];
  const effectiveSystemPrompt = resolveEffectiveSystemPrompt(
    system_prompt,
    inject_temporal_context,
    temporal_timezone,
  );
  const parsedMaxResults =
    web_search_max_results === undefined
    || web_search_max_results === null
    || web_search_max_results === ""
      ? undefined
      : Number(web_search_max_results);
  const serverToolsPayload = buildServerToolsPayload(openRouterServerTools, {
    webSearch: {
      engine: web_search_engine,
      max_results: Number.isFinite(parsedMaxResults) ? parsedMaxResults : undefined,
    },
  });

  // 1. Credentials. OpenRouter managed calls use DYPAI's platform key.
  const managed = isManagedAIProvider(providerId);
  let apiKey = "";
  let effectiveMaxOutputTokens: number | undefined;
  let managedProviderOptions: ReturnType<typeof managedAIProviderOptions>;
  let effectiveModel = model;
  if (managed) {
    apiKey = resolveManagedAIApiKey();
    const policy = getManagedAIPolicy();
    effectiveModel = resolveManagedModel(model, policy);
    managedProviderOptions = managedAIProviderOptions(effectiveModel, undefined, model, policy.aliases);
    effectiveMaxOutputTokens = clampManagedMaxOutputTokens(max_output_tokens, policy);
    await enforceManagedAIPolicy(effectiveModel, effectiveMaxOutputTokens);
    enforceManagedServerToolsPolicy(openRouterServerTools, policy);
  } else {
    apiKey = credentials.apiKey || credentials.token || credentials.api_key || "";
  }
  if (!apiKey) {
    throw new Error(`API Key not found for provider ${providerId}.`);
  }

  // 2. Resolve tools
  const toolIds = Array.isArray(toolIdsRaw)
    ? toolIdsRaw.map((t: any) => String(t).trim()).filter(Boolean)
    : [];
  const { endpoints, definitions: toolDefinitions } = await resolveToolEndpoints(toolIds, ctx);

  const tools: Record<string, any> = {};
  for (const def of toolDefinitions) {
    const endpoint = endpoints.get(def.function.name);
    if (!endpoint) continue;
    tools[def.function.name] = {
      description: def.function.description,
      // ai@6 reads tool.inputSchema (not .parameters); with the wrong key the
      // model receives an empty schema and the LLM's args go unvalidated.
      inputSchema: jsonSchema(def.function.parameters),
      execute: async (args: any) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Tool '${def.function.name}' timeout (${tool_timeout}s)`)), tool_timeout * 1000);
        });
        try {
          return await Promise.race([
            executeToolWorkflow(def.function.name, args as Record<string, any>, endpoint, ctx),
            timeoutPromise,
          ]);
        } catch (error: any) {
          return { ok: false, tool: def.function.name, error: error.message };
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
    };
  }

  const knowledgeTables = normalizeKnowledgeTables(knowledgeRaw);
  if (knowledgeTables.length > 0) {
    const { tools: knowledgeTools, missing } = await buildKnowledgeAITools(
      knowledgeTables,
      ctx,
      Number(tool_timeout) || 30,
    );
    if (missing.length > 0) {
      throw knowledgeUnavailableError(missing);
    }
    Object.assign(tools, knowledgeTools);
  }

  if (webSearchEnabled) {
    Object.assign(
      tools,
      buildWebSearchAITools(
        {
          engine: web_search_engine,
          maxResults: Number.isFinite(parsedMaxResults) ? parsedMaxResults : undefined,
        },
        ctx,
        Number(tool_timeout) || 30,
      ),
    );
  }

  const hasTools = Object.keys(tools).length > 0;

  // 3. Memory: load history
  const memoryConfig: MemoryConfig = {
    mode: (memory_mode || "none") as MemoryMode,
    sessionId: session_id || data.session_id,
    userId: currentUser?.id,
    endpointId: currentUser?.workflow_id,
    window: Math.min(Math.max(memory_window || 20, 1), 100),
    maxTokens: Math.min(Math.max(memory_max_tokens || 4000, 100), 32000),
  };

  let memoryMessages: Array<{ role: string; content: any }> = [];
  if (memoryConfig.mode !== "none" && sql) {
    const loaded = await loadMemory(sql, memoryConfig);
    if (loaded.length > 0) {
      memoryMessages = loaded;
      logger.info(`[Stream] Loaded ${loaded.length} messages from memory`);
    }
  }

  // 4. Build messages
  const hasMessages = Array.isArray(inputMessages) && inputMessages.length > 0;
  // Input messages from HTTP request body (data.messages or agentParams.messages)
  const requestMessages = hasMessages ? inputMessages : (Array.isArray(data.messages) ? data.messages : []);
  const hasRequestMessages = requestMessages.length > 0;
  const requestPrompt = prompt || data.prompt || data.message || "";

  let finalMessages: Array<{ role: string; content: any }>;
  if (hasRequestMessages) {
    finalMessages = [...memoryMessages, ...requestMessages];
  } else if (memoryMessages.length > 0 && requestPrompt) {
    finalMessages = [...memoryMessages, { role: "user", content: requestPrompt }];
  } else if (requestPrompt) {
    finalMessages = [{ role: "user", content: requestPrompt }];
  } else {
    finalMessages = memoryMessages;
  }

  const useMessagesMode = finalMessages.length > 0;
  let managedUsageRecorded = false;
  const streamAccounting = createOpenRouterStreamAccounting();

  async function recordManagedStreamUsage(event: any, billingStatus: "finished" | "aborted") {
    if (!managed || managedUsageRecorded) return;
    managedUsageRecorded = true;

    const stepUsage = sumStepUsage(event?.steps);
    const usage = event?.usage || event?.totalUsage || {};
    const { generationId, costUsd: openrouterCostUsd } = await streamAccounting.resolve(event);

    await recordManagedAIUsage({
      provider: MANAGED_OPENROUTER_PROVIDER,
      model: effectiveModel,
      generationId,
      inputTokens: Number(usage.inputTokens ?? stepUsage.inputTokens ?? 0),
      outputTokens: Number(usage.outputTokens ?? stepUsage.outputTokens ?? 0),
      totalTokens: Number(usage.totalTokens ?? stepUsage.totalTokens ?? 0),
      openrouterCostUsd,
      outputMode: "stream",
      ctx: {
        ...ctx,
        context: {
          ...ctx.context,
          currentUser: {
            ...ctx.context.currentUser,
            ai_stream_billing_status: billingStatus,
          },
        } as any,
      },
    });
  }

  // 5. Stream with Vercel AI SDK
  const baseStreamOptions = {
    // The OpenAI adapter strips OpenRouter's usage.cost from parsed usage.
    // Raw frames remain server-side; toUIMessageStreamResponse drops them.
    includeRawChunks: managed,
    onChunk: ({ chunk }: any) => {
      if (managed && chunk.type === "raw") streamAccounting.observe(chunk.rawValue);
    },
    model: getModel(providerId, effectiveModel, apiKey, serverToolsPayload, ctx),
    system: effectiveSystemPrompt || undefined,
    temperature,
    maxOutputTokens: effectiveMaxOutputTokens,
          maxRetries: managed && isVerticalAIProject() ? 1 : undefined,
    providerOptions: managed
      ? managedProviderOptions
      : undefined,
    abortSignal: ctx.abortSignal,
    stopWhen: stepCountIs(hasTools ? (managed && isVerticalAIProject() ? Math.min(max_iterations, 8) : max_iterations) : 1),
    tools: hasTools ? tools : undefined,
    onFinish: async (event: any) => {
      // Save to memory after stream completes
      if (memoryConfig.mode !== "none" && sql && event.text) {
        const toSave: Array<{ role: string; content: string }> = [];

        // Save user input
        if (hasRequestMessages && requestMessages.length > 0) {
          const lastUserMsg = requestMessages[requestMessages.length - 1];
          if (lastUserMsg?.role === "user") {
            toSave.push({
              role: "user",
              content: typeof lastUserMsg.content === "string" ? lastUserMsg.content : JSON.stringify(lastUserMsg.content),
            });
          }
        } else if (requestPrompt) {
          toSave.push({ role: "user", content: requestPrompt });
        }

        // Save assistant response
        toSave.push({ role: "assistant", content: event.text });

        await saveToMemory(sql, memoryConfig, toSave).catch((err) => {
          logger.warn(`[Stream] Failed to save memory: ${err.message}`);
        });
      }

      await recordManagedStreamUsage(event, "finished");

      logger.info(`[Stream] Finished: ${event.usage.totalTokens} tokens`);
    },
    onAbort: async (event: any) => {
      await recordManagedStreamUsage(event, "aborted");
      logger.info(`[Stream] Aborted after ${event.steps?.length || 0} completed steps`);
    },
  };

  const result = useMessagesMode
    ? streamText({
        ...baseStreamOptions,
        messages: finalMessages.map((m: any) => ({
          role: m.role,
          content: toSDKContent(m.content),
        })),
      })
    : streamText({
        ...baseStreamOptions,
        prompt: requestPrompt,
      });

  return result.toUIMessageStreamResponse();
}
