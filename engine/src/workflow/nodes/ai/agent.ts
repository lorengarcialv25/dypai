import { isVerticalAIProject } from "../../../core/vertical-ai-runtime";
import { generateText, generateObject, jsonSchema, stepCountIs } from "ai";
import { yieldWorkWhile } from "../../../core/work-slot";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import {
  defineNode,
  type NodeExecutionContext,
  type NodeValidationIssue,
  type ParameterWidget,
} from "../types";
import type { AIAgentInput, AIAgentOutput, MessageContent } from "./types";
import {
  resolveToolEndpoints,
  executeToolWorkflow,
  type ToolEndpoint,
} from "./tools";
import { userLogCredential, userLogAI } from "../../../core/userLog";
import { logger } from "../../../core/logger";
import { loadMemory, saveToMemory, type MemoryMode, type MemoryConfig } from "./memory";
import { validateWorkspaceForAgentBinding } from "../agent-workspace";
import {
  MANAGED_OPENROUTER_PROVIDER,
  clampManagedMaxOutputTokens,
  enforceManagedAIPolicy,
  enforceManagedServerToolsPolicy,
  extractOpenRouterCostUsd,
  fetchOpenRouterGenerationCostUsd,
  getManagedAIPolicy,
  getOpenRouterModel,
  isManagedAIModelAvailabilityError,
  isManagedAIProvider,
  managedAIProviderOptions,
  managedAIModelAvailabilityError,
  type ManagedAIBillingResult,
  recordManagedAIUsage,
  resolveManagedAIApiKey,
  resolveManagedModel,
} from "./managed";
import { resolveEffectiveSystemPrompt, isValidTemporalTimezone } from "./temporal";
import {
  buildServerToolsPayload,
  DEFAULT_WEB_SEARCH_ENGINE,
  isValidWebSearchEngine,
  normalizeServerTools,
  OPENROUTER_SERVER_TOOL_OPTIONS,
  WEB_SEARCH_ENGINE_OPTIONS,
  WEB_SEARCH_MAX_RESULTS_LIMIT,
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
      throw new Error(`Proveedor de IA no soportado: ${providerId}`);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────

const parseOptionalNumber = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const normalizeStringList = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry || "").trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.map((entry) => String(entry || "").trim()).filter(Boolean);
      }
    } catch {
      return value.split(",").map((entry) => entry.trim()).filter(Boolean);
    }
  }
  return [];
};

// ─── Convert message content to SDK format ───────────────────────────

function toSDKContent(content: MessageContent): any {
  // Plain string — return as-is (SDK handles it)
  if (typeof content === "string") return content;

  // Array of content parts — convert to SDK format
  if (!Array.isArray(content)) return String(content ?? "");

  return content.map((part) => {
    switch (part.type) {
      case "text":
        return { type: "text" as const, text: part.text };
      case "image":
        return { type: "image" as const, image: part.image };
      case "file":
        // SDK expects 'mediaType' not 'mimeType'
        return {
          type: "file" as const,
          data: part.data,
          mediaType: part.mediaType || part.mimeType,
        };
      default:
        return { type: "text" as const, text: JSON.stringify(part) };
    }
  });
}

// ─── Build Vercel AI SDK tools from endpoints ────────────────────────

export function buildAITools(
  endpoints: Map<string, ToolEndpoint>,
  definitions: Array<{ function: { name: string; description: string; parameters: any } }>,
  ctx: NodeExecutionContext,
  timeoutSeconds: number
) {
  const tools: Record<string, any> = {};

  for (const def of definitions) {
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
          timer = setTimeout(
            () => reject(new Error(`Tool '${def.function.name}' excedió el tiempo máximo (${timeoutSeconds}s).`)),
            timeoutSeconds * 1000
          );
        });

        try {
          const result = await Promise.race([
            executeToolWorkflow(def.function.name, args as Record<string, any>, endpoint, ctx),
            timeoutPromise,
          ]);
          return result;
        } catch (error: any) {
          return { ok: false, tool: def.function.name, error: error.message };
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
    };
  }

  return tools;
}

// ─── Node definition ─────────────────────────────────────────────────

export const AIAgentNode = defineNode({
  type: "agent",
  displayName: "AI Agent",
  description: "Agente de IA con soporte multi-proveedor y herramientas basadas en workflows.",
  icon: "https://static.dypai.es/icons/openai.svg",
  logo_url: "https://static.dypai.es/icons/openai.svg",
  logo_url_dark: "https://static.dypai.es/icons/openai_dark.svg",
  color: "#10a37f",
  version: "0.2.0",
  category: "AI",
  callableByAgent: false,
  parameters: [
    {
      name: "system_prompt",
      displayName: "System Prompt",
      type: "string",
      required: false,
      description: "Instrucciones del sistema para el agente.",
    },
    {
      name: "prompt",
      displayName: "Prompt",
      type: "string",
      required: false,
      description: "Mensaje del usuario (modo simple). Si se envía 'messages', este campo se ignora.",
    },
    {
      name: "messages",
      displayName: "Messages (Chat Mode)",
      type: "json",
      required: false,
      default: [],
      description: "Historial de conversación [{role: 'user'|'assistant', content: '...'}]. Si se envía, tiene prioridad sobre 'prompt'.",
      visibility: "agent" as any,
    },
    {
      name: "provider",
      displayName: "Proveedor",
      type: "options",
      options: [
        { name: "OpenAI", value: "openai", icon: "https://static.dypai.es/icons/openai.svg", icon_dark: "https://static.dypai.es/icons/openai_dark.svg" },
        { name: "DYPAI Managed", value: MANAGED_OPENROUTER_PROVIDER, icon: "https://static.dypai.es/icons/openai.svg", icon_dark: "https://static.dypai.es/icons/openai_dark.svg" },
        { name: "Anthropic", value: "anthropic", icon: "https://static.dypai.es/icons/anthropic_black.svg", icon_dark: "https://static.dypai.es/icons/anthropic_white.svg" },
        { name: "Gemini", value: "gemini", icon: "https://static.dypai.es/icons/gemini.svg" },
      ],
      default: "openai",
      required: true,
    },
    {
      name: "credential_id",
      displayName: "Credenciales OpenAI",
      type: "credentialsSelect",
      credentialType: "openai",
      required: true,
      displayOptions: { show: { provider: ["openai"] } },
      description: "Selecciona tu credencial de OpenAI.",
    },
    {
      name: "credential_id",
      displayName: "Credenciales Anthropic",
      type: "credentialsSelect",
      credentialType: "anthropic",
      required: true,
      displayOptions: { show: { provider: ["anthropic"] } },
      description: "Selecciona tu credencial de Anthropic.",
    },
    {
      name: "credential_id",
      displayName: "Credenciales Gemini",
      type: "credentialsSelect",
      credentialType: "gemini",
      required: true,
      displayOptions: { show: { provider: ["gemini"] } },
      description: "Selecciona tu credencial de Gemini.",
    },
    {
      name: "model",
      displayName: "Modelo",
      type: "string",
      required: true,
      default: "gpt-4o",
      typeOptions: {
        widget: "ai_model_select" as ParameterWidget,
        providerField: "provider",
        credentialField: "credential_id",
      },
      placeholder: "ej: gpt-4o, claude-sonnet-4-5, gemini-3-flash-preview",
      description: "ID del modelo. El frontend carga los modelos disponibles dinámicamente.",
    },
    {
      name: "max_output_tokens",
      displayName: "Max Output Tokens",
      type: "number",
      default: 1024,
      required: false,
      description: "Máximo de tokens de salida. En DYPAI Managed se limita por plan.",
    },
    {
      name: "tool_ids",
      displayName: "Herramientas (Tools)",
      type: "multiOptions",
      required: false,
      default: [],
      typeOptions: {
        widget: "agent_tool_select" as ParameterWidget,
      },
      description:
        "Endpoints marcados como tool (is_tool=true) que el agente puede invocar. " +
        "Engine param: tool_ids accepts endpoint names or UUIDs. " +
        "YAML/Flow authoring: prefer `.agent(..., { tools: [<endpoint_name>, ...] })` " +
        "so the compiler validates that every name exists and is marked is_tool.",
    },
    {
      name: "max_iterations",
      displayName: "Máximo de Iteraciones",
      type: "number",
      default: 5,
      required: false,
      description: "Número máximo de rondas de tool calling.",
    },
    {
      name: "temperature",
      displayName: "Temperatura",
      type: "number",
      default: 0.7,
      required: false,
    },
    {
      name: "tool_timeout",
      displayName: "Tool Timeout (s)",
      type: "number",
      default: 30,
      required: false,
      description: "Tiempo máximo por tool call antes de abortarla.",
    },
    {
      name: "inject_temporal_context",
      displayName: "Inyectar contexto temporal",
      type: "boolean",
      default: true,
      required: false,
      description:
        "Antepone la fecha y hora actuales del servidor al system prompt para que el agente interprete correctamente 'hoy', 'mañana', etc.",
    },
    {
      name: "temporal_timezone",
      displayName: "Zona horaria",
      type: "string",
      default: "Europe/Madrid",
      required: false,
      description: "Zona horaria IANA usada para el contexto temporal inyectado.",
      displayOptions: { show: { inject_temporal_context: [true] } },
    },
    {
      name: "web_search",
      displayName: "Búsqueda web (DYPAI Managed)",
      type: "boolean",
      default: false,
      required: false,
      description:
        "Activa búsqueda en internet y lectura de URLs como tools built-in del agente. " +
        "Se descuentan AI Credits por búsqueda — no requiere API key del usuario. " +
        "Funciona con cualquier proveedor de modelo (Managed o BYOK).",
    },
    {
      name: "web_search_engine",
      displayName: "Web Search Engine",
      type: "options",
      options: WEB_SEARCH_ENGINE_OPTIONS,
      default: DEFAULT_WEB_SEARCH_ENGINE,
      required: false,
      description:
        "Preferencia de motor (reservado para futuras integraciones). " +
        "La búsqueda usa la infraestructura DYPAI Managed por defecto.",
      displayOptions: { show: { web_search: [true] } },
    },
    {
      name: "web_search_max_results",
      displayName: "Web Search Max Results",
      type: "number",
      required: false,
      description:
        "Máximo de resultados por búsqueda (1-25). Si se deja vacío, se usa el valor por defecto.",
      displayOptions: { show: { web_search: [true] } },
    },
    {
      name: "server_tools",
      displayName: "OpenRouter Server Tools (avanzado)",
      type: "multiOptions",
      options: OPENROUTER_SERVER_TOOL_OPTIONS,
      default: [],
      required: false,
      description:
        "Herramientas nativas de OpenRouter ejecutadas server-side (datetime, image generation). " +
        "Para búsqueda web usa el toggle 'Búsqueda web' — no requiere API key. Solo DYPAI Managed.",
      displayOptions: { show: { provider: [MANAGED_OPENROUTER_PROVIDER] } },
    },
    {
      name: "knowledge",
      displayName: "Knowledge (tablas semánticas)",
      type: "json",
      default: [],
      required: false,
      description:
        "Tablas public.* con búsqueda semántica habilitada (manage_table_semantics). " +
        "El agente recibe una tool auto-generada por tabla (knowledge_<tabla>) para consultar datos por significado.",
      visibility: "both" as any,
    },
    // ── Memory parameters ────────────────────────────────────────────
    {
      name: "memory_mode",
      displayName: "Memory",
      type: "options",
      options: [
        { name: "None (stateless)", value: "none" },
        { name: "Per Session", value: "session" },
        { name: "Per User", value: "user" },
      ],
      default: "none",
      required: false,
      description: "How the agent remembers past conversations. 'Session' keeps history per session_id. 'User' remembers across all sessions for the same user.",
    },
    {
      name: "session_id",
      displayName: "Session ID",
      type: "string",
      required: false,
      default: "${input.session_id}",
      description: "Unique conversation identifier. Typically passed from the frontend. Each session_id has its own memory.",
      displayOptions: { show: { memory_mode: ["session"] } },
    },
    {
      name: "memory_window",
      displayName: "Memory Window (messages)",
      type: "number",
      default: 20,
      required: false,
      description: "Max number of recent messages to load (default 20).",
      displayOptions: { show: { memory_mode: ["session", "user"] } },
    },
    {
      name: "memory_max_tokens",
      displayName: "Memory Max Tokens",
      type: "number",
      default: 4000,
      required: false,
      description: "Max tokens to load from memory (default 4000). Oldest messages are dropped first. This prevents long conversations from consuming the model's entire context window.",
      displayOptions: { show: { memory_mode: ["session", "user"] } },
    },
    // ── Structured Output ────────────────────────────────────────────
    {
      name: "output_schema",
      displayName: "Output Schema (JSON)",
      type: "json",
      required: false,
      default: null,
      description:
        "If set, the agent returns structured JSON matching this schema instead of free text. " +
        "Uses generateObject() for guaranteed schema compliance. " +
        'Example: {"type":"object","properties":{"sentiment":{"type":"string","enum":["positive","negative","neutral"]},"confidence":{"type":"number"}}}',
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "active_workspace_id",
      displayName: "Active Workspace ID",
      type: "string",
      required: false,
      description:
        "UUID of the agent workspace bound to this run. Injected into tool context as agent_workspace_id so workspace tools never need the LLM to pass workspace_id.",
      visibility: "both",
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const {
      provider,
      prompt,
      model,
      temperature,
      max_iterations,
      credential_id,
      tool_timeout,
      max_output_tokens,
      server_tools,
      web_search,
      temporal_timezone,
      inject_temporal_context,
      web_search_engine,
      web_search_max_results,
      knowledge,
      output_schema: outputSchemaParam,
    } = params;

    // prompt o messages — al menos uno debe tener contenido (pero ambos pueden usar placeholders)
    const hasPromptPlaceholder = typeof prompt === "string" && prompt.includes("${");
    const hasMessages = Array.isArray(params.messages) && params.messages.length > 0;
    const hasMessagesPlaceholder = typeof params.messages === "string" && params.messages.includes("${");
    if (!hasMessages && !hasMessagesPlaceholder && typeof prompt === "string" && prompt.trim().length === 0 && !hasPromptPlaceholder) {
      issues.push({ error: "parameter_missing", detail: "'Prompt' o 'Messages' debe tener contenido." });
    }

    const hasModelPlaceholder = typeof model === "string" && model.includes("${");
    // Managed may leave the model unset — the engine resolves the platform
    // default at runtime (resolveManagedModel). BYOK still requires a model.
    if (
      typeof model === "string"
      && model.trim().length === 0
      && !hasModelPlaceholder
      && provider !== MANAGED_OPENROUTER_PROVIDER
    ) {
      issues.push({ error: "parameter_missing", detail: "'Model' no puede estar vacío." });
    }

    const hasCredentialPlaceholder = typeof credential_id === "string" && credential_id.includes("${");
    if (typeof credential_id === "string" && credential_id.trim().length > 0 && !hasCredentialPlaceholder) {
      const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidLike.test(credential_id.trim())) {
        issues.push({ error: "invalid_parameter", detail: "'credential_id' debe tener formato UUID válido." });
      }
    }

    if (typeof model === "string" && model.trim().length > 0 && !hasModelPlaceholder) {
      const n = model.trim().toLowerCase();
      const isOpenAI = n.startsWith("gpt") || n.startsWith("o1") || n.startsWith("o3");
      const isAnthropic = n.startsWith("claude");
      const isGemini = n.startsWith("gemini");
      // Managed: a non-OpenRouter value (e.g. the node default "gpt-4o") is not an
      // error — resolveManagedModel falls back to the platform default at runtime.
      if (provider === "openai" && (isAnthropic || isGemini))
        issues.push({ error: "invalid_parameter", detail: `'${model}' no parece un modelo de OpenAI.` });
      if (provider === "anthropic" && (isOpenAI || isGemini))
        issues.push({ error: "invalid_parameter", detail: `'${model}' no parece un modelo de Anthropic.` });
      if (provider === "gemini" && (isOpenAI || isAnthropic))
        issues.push({ error: "invalid_parameter", detail: `'${model}' no parece un modelo de Gemini.` });
    }

    if (temperature !== undefined && temperature !== null && temperature !== "") {
      const temp = Number(temperature);
      if (Number.isNaN(temp)) issues.push({ error: "invalid_parameter", detail: "'Temperature' debe ser un número." });
      else if (temp < 0 || temp > 2) issues.push({ error: "invalid_parameter", detail: "'Temperature' debe estar entre 0 y 2." });
    }

    if (max_iterations !== undefined && max_iterations !== null && max_iterations !== "") {
      const iter = Number(max_iterations);
      if (Number.isNaN(iter)) issues.push({ error: "invalid_parameter", detail: "'Máximo de Iteraciones' debe ser un número." });
      else if (!Number.isInteger(iter) || iter < 1 || iter > 20) issues.push({ error: "invalid_parameter", detail: "'Máximo de Iteraciones' debe ser un entero entre 1 y 20." });
    }

    if (tool_timeout !== undefined && tool_timeout !== null && tool_timeout !== "") {
      const timeout = Number(tool_timeout);
      if (Number.isNaN(timeout)) issues.push({ error: "invalid_parameter", detail: "'Tool Timeout' debe ser un número." });
      else if (timeout < 1 || timeout > 300) issues.push({ error: "invalid_parameter", detail: "'Tool Timeout' debe estar entre 1 y 300 segundos." });
    }

    if (max_output_tokens !== undefined && max_output_tokens !== null && max_output_tokens !== "") {
      const maxTokens = Number(max_output_tokens);
      if (Number.isNaN(maxTokens)) issues.push({ error: "invalid_parameter", detail: "'Max Output Tokens' debe ser un número." });
      else if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 200000) issues.push({ error: "invalid_parameter", detail: "'Max Output Tokens' debe estar entre 1 y 200000." });
    }

    const normalizedServerTools = normalizeServerTools(server_tools);
    const webSearchEnabled = resolveWebSearchEnabled(web_search, normalizedServerTools);
    const openRouterServerTools = stripLegacyWebServerTools(normalizedServerTools);

    if (openRouterServerTools.length > 0 && provider !== MANAGED_OPENROUTER_PROVIDER) {
      issues.push({
        error: "invalid_parameter",
        detail: "Las OpenRouter server tools solo están disponibles en DYPAI Managed.",
      });
    }

    if (web_search !== undefined && web_search !== null && web_search !== "") {
      const enabled = web_search === true || web_search === "true";
      const disabled = web_search === false || web_search === "false";
      if (!enabled && !disabled) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Búsqueda web' debe ser true o false.",
        });
      }
    }

    if (inject_temporal_context !== undefined && inject_temporal_context !== null && inject_temporal_context !== "") {
      const enabled = inject_temporal_context === true || inject_temporal_context === "true";
      const disabled = inject_temporal_context === false || inject_temporal_context === "false";
      if (!enabled && !disabled) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Inyectar contexto temporal' debe ser true o false.",
        });
      }
    }

    if (
      typeof temporal_timezone === "string"
      && temporal_timezone.trim().length > 0
      && !isValidTemporalTimezone(temporal_timezone)
    ) {
      issues.push({
        error: "invalid_parameter",
        detail: `'Zona horaria' no es válida: '${temporal_timezone}'.`,
      });
    }

    if (
      webSearchEnabled
      && web_search_engine !== undefined
      && web_search_engine !== null
      && web_search_engine !== ""
      && !isValidWebSearchEngine(web_search_engine)
    ) {
      issues.push({
        error: "invalid_parameter",
        detail: `'Web Search Engine' no es válido: '${web_search_engine}'.`,
      });
    }

    if (
      webSearchEnabled
      && web_search_max_results !== undefined
      && web_search_max_results !== null
      && web_search_max_results !== ""
    ) {
      const maxResults = Number(web_search_max_results);
      if (
        Number.isNaN(maxResults)
        || !Number.isInteger(maxResults)
        || maxResults < 1
        || maxResults > WEB_SEARCH_MAX_RESULTS_LIMIT
      ) {
        issues.push({
          error: "invalid_parameter",
          detail: `'Web Search Max Results' debe ser un entero entre 1 y ${WEB_SEARCH_MAX_RESULTS_LIMIT}.`,
        });
      }
    }

    const knowledgeTables = normalizeKnowledgeTables(knowledge);
    const hasOutputSchema = outputSchemaParam
      && typeof outputSchemaParam === "object"
      && Object.keys(outputSchemaParam).length > 0;
    if (knowledgeTables.length > 0 && hasOutputSchema) {
      issues.push({
        error: "invalid_parameter",
        detail: "'knowledge' usa tools y no se puede combinar con 'output_schema'.",
      });
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext): Promise<AIAgentOutput> => {
    const {
      provider: providerId,
      model,
      system_prompt,
      prompt,
      messages: inputMessages,
      max_iterations = 5,
      temperature = 0.7,
      tool_ids: toolIdsRaw = [],
      tool_timeout = 30,
      max_output_tokens,
      memory_mode = "none",
      session_id,
      memory_window = 20,
      memory_max_tokens = 4000,
      output_schema: rawOutputSchema = null,
      active_workspace_id,
      inject_temporal_context = true,
      temporal_timezone = "Europe/Madrid",
      server_tools: serverToolsRaw = [],
      web_search: webSearchRaw = false,
      web_search_engine = DEFAULT_WEB_SEARCH_ENGINE,
      web_search_max_results,
      knowledge: knowledgeRaw = [],
    } = ctx.input as AIAgentInput & {
      memory_mode?: MemoryMode;
      session_id?: string;
      memory_window?: number;
      memory_max_tokens?: number;
      output_schema?: Record<string, any> | null;
      max_output_tokens?: number;
      active_workspace_id?: string;
    };

    const toolIds = normalizeStringList(toolIdsRaw);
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
    const serverToolsPayload = buildServerToolsPayload(openRouterServerTools, {
      webSearch: {
        engine: web_search_engine,
        max_results: parseOptionalNumber(web_search_max_results),
      },
    });

    const userSnapshot = ctx.context.currentUser
      ? { ...ctx.context.currentUser }
      : {};
    let workspaceBindingApplied = false;

    // Bind active workspace to agent execution context (server-side, not LLM-controlled).
    const resolvedWorkspaceId = typeof active_workspace_id === "string"
      ? active_workspace_id.trim()
      : "";
    if (resolvedWorkspaceId) {
      if (!ctx.sql) {
        throw new Error("active_workspace_id requires database access");
      }
      const userId = ctx.context.currentUser?.id ?? ctx.context.currentUser?.sub ?? null;
      const { owner_user_id } = await validateWorkspaceForAgentBinding(
        ctx.sql,
        resolvedWorkspaceId,
        userId,
      );
      ctx.context.currentUser = {
        ...(ctx.context.currentUser || {}),
        agent_workspace_id: resolvedWorkspaceId,
        agent_workspace_owner_user_id: owner_user_id ?? userId ?? null,
      };
      workspaceBindingApplied = true;
    }

    let managed = false;
    let effectiveModel = model;

    try {
    // 1. Credenciales del provider. DYPAI Managed usa la key de plataforma
    // de OpenRouter; los providers directos conservan BYOK por credential_id.
    managed = isManagedAIProvider(providerId);
    // For managed, the model is a platform decision: when the flow leaves it
    // unset (or uses the node's generic default), resolve it to the platform
    // default. BYOK providers keep whatever model was given.
    let apiKey = "";
    let effectiveMaxOutputTokens: number | undefined;
    let managedProviderOptions: ReturnType<typeof managedAIProviderOptions>;
    if (managed) {
      apiKey = resolveManagedAIApiKey();
      const policy = getManagedAIPolicy();
      effectiveModel = resolveManagedModel(model, policy);
      managedProviderOptions = managedAIProviderOptions(effectiveModel, undefined, model, policy.aliases);
      effectiveMaxOutputTokens = clampManagedMaxOutputTokens(max_output_tokens, policy);
      await enforceManagedAIPolicy(effectiveModel, effectiveMaxOutputTokens);
      enforceManagedServerToolsPolicy(openRouterServerTools, policy);
    } else {
      apiKey = ctx.credentials.apiKey || ctx.credentials.token || ctx.credentials.api_key || "";
    }
    if (!apiKey) {
      userLogCredential.missingApiKey(providerId);
      throw new Error(`API Key no encontrada para el proveedor ${providerId}. Selecciona una credencial válida.`);
    }

    // 2. Resolver tools (workflows marcados como is_tool)
    const { endpoints, definitions: toolDefinitions } = await resolveToolEndpoints(toolIds, ctx);

    if (toolIds.length > 0 && endpoints.size === 0) {
      throw new Error("Ninguna de las herramientas configuradas está disponible. Verifica que los endpoints existen, están activos y marcados como tool.");
    }

    // 3. Construir tools para el SDK
    const aiTools = buildAITools(endpoints, toolDefinitions, ctx, Number(tool_timeout) || 30);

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
      Object.assign(aiTools, knowledgeTools);
    }

    if (webSearchEnabled) {
      Object.assign(
        aiTools,
        buildWebSearchAITools(
          {
            engine: web_search_engine,
            maxResults: parseOptionalNumber(web_search_max_results),
          },
          ctx,
          Number(tool_timeout) || 30,
        ),
      );
    }

    const hasTools = Object.keys(aiTools).length > 0;

    // 4. Memory: load conversation history
    const memoryConfig: MemoryConfig = {
      mode: memory_mode as MemoryMode,
      sessionId: session_id,
      userId: ctx.context.currentUser?.id,
      endpointId: ctx.context.currentUser?.workflow_id,
      window: Math.min(Math.max(memory_window || 20, 1), 100),
      maxTokens: Math.min(Math.max(memory_max_tokens || 4000, 100), 32000),
    };

    let memoryMessages: Array<{ role: string; content: any }> = [];
    if (memoryConfig.mode !== "none" && ctx.sql) {
      const loaded = await loadMemory(ctx.sql, memoryConfig);
      if (loaded.length > 0) {
        memoryMessages = loaded;
        logger.info(`[Agent] Loaded ${loaded.length} messages from memory (${memoryConfig.mode})`);
      }
    }

    // 5. Preparar mensajes: memory + input
    const stepLog: Array<{ step: number; type: string; tools?: string[]; tokens?: number }> = [];
    const hasMessages = Array.isArray(inputMessages) && inputMessages.length > 0;

    // Build final messages array: memory history + current input
    let finalMessages: Array<{ role: string; content: any }>;
    if (hasMessages) {
      // Chat mode: memory history + new messages from frontend
      finalMessages = [...memoryMessages, ...inputMessages];
    } else if (memoryMessages.length > 0 && prompt) {
      // Simple prompt with memory: convert to messages mode so history is included
      finalMessages = [...memoryMessages, { role: "user", content: prompt }];
    } else {
      // No memory history: keep original behavior (prompt mode or messages mode)
      finalMessages = memoryMessages; // empty if no memory
    }

    // Use messages mode only if we actually have messages to send
    // If no memory and no inputMessages, fall back to prompt mode (original behavior)
    const useMessagesMode = finalMessages.length > 0 || hasMessages;

    // Parse output schema if provided
    const outputSchema = rawOutputSchema && typeof rawOutputSchema === "object" && Object.keys(rawOutputSchema).length > 0
      ? rawOutputSchema
      : null;

    // Common options for both modes
    const modelInstance = getModel(providerId, effectiveModel, apiKey, serverToolsPayload, ctx);
    const messageInput = useMessagesMode
      ? { messages: finalMessages.map((m: any) => ({ role: m.role, content: toSDKContent(m.content) })) }
      : { prompt: prompt || "" };

    let finalContent: string | null = null;
      let structuredOutput: any = undefined;
      let responseMessages: any[] = [];
      let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      let generationId: string | undefined;
      let openrouterCostUsd = 0;
      let managedBilling: ManagedAIBillingResult | null = null;

      if (outputSchema) {
        // ── Structured Output Mode: generateObject ──────────────────
        const result = await yieldWorkWhile(() => generateObject({
          model: modelInstance,
          system: effectiveSystemPrompt || undefined,
          ...messageInput,
          temperature,
          maxOutputTokens: effectiveMaxOutputTokens,
          maxRetries: managed && isVerticalAIProject() ? 1 : undefined,
          providerOptions: managed
            ? managedProviderOptions
            : undefined,
          schema: jsonSchema(outputSchema),
          abortSignal: ctx.abortSignal,
        }));

        structuredOutput = result.object;
        finalContent = JSON.stringify(result.object);
        usage = {
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
          totalTokens: result.usage.totalTokens ?? 0,
        };
        generationId = result.response?.id;
        openrouterCostUsd = extractOpenRouterCostUsd(result);

        logger.info(`[Agent] Structured output generated (${usage.totalTokens} tokens)`);

      } else {
        // ── Text Mode: generateText (with tools) ────────────────────
        const result = await yieldWorkWhile(() => generateText({
          model: modelInstance,
          system: effectiveSystemPrompt || undefined,
          ...messageInput,
          temperature,
          maxOutputTokens: effectiveMaxOutputTokens,
          maxRetries: managed && isVerticalAIProject() ? 1 : undefined,
          providerOptions: managed
            ? managedProviderOptions
            : undefined,
          abortSignal: ctx.abortSignal,
          stopWhen: stepCountIs(hasTools ? (managed && isVerticalAIProject() ? Math.min(max_iterations, 8) : max_iterations) : 1),
          tools: hasTools ? aiTools : undefined,
          onStepFinish: (event) => {
            const toolNames = event.toolCalls?.map((tc) => tc.toolName) || [];
            const stepType =
              toolNames.length > 0 ? "tool" : String(event.finishReason || "unknown");
            stepLog.push({
              step: stepLog.length + 1,
              type: stepType,
              tools: toolNames.length > 0 ? toolNames : undefined,
              tokens: event.usage?.totalTokens,
            });
            if (toolNames.length > 0) {
              logger.info(
                `[Agent] Step ${stepLog.length}: called tools [${toolNames.join(", ")}] (${event.usage?.totalTokens ?? 0} tokens)`
              );
            }
          },
        }));

        if (stepLog.length > 1) {
          logger.info(`[Agent] Completed in ${stepLog.length} steps, total tokens: ${result.usage.totalTokens}`);
        }

        responseMessages = result.response.messages;
        const totalUsage = result.totalUsage || result.usage;
        usage = {
          inputTokens: totalUsage.inputTokens ?? 0,
          outputTokens: totalUsage.outputTokens ?? 0,
          totalTokens: totalUsage.totalTokens ?? 0,
        };
        generationId = result.response?.id;
        openrouterCostUsd = extractOpenRouterCostUsd(result);

        // Extract text or fallback to last tool result
        finalContent = result.text || null;
        if (!finalContent && responseMessages.length > 0) {
          const lastMsg = responseMessages[responseMessages.length - 1];
          if (lastMsg.role === "tool" && Array.isArray(lastMsg.content)) {
            const lastToolResult = lastMsg.content.find(
              (c: any) => c?.type === "tool-result"
            );
            if (lastToolResult?.type === "tool-result") {
              const out = lastToolResult.output;
              if (out && (out.type === "text" || out.type === "json")) {
                finalContent =
                  typeof out.value === "string"
                    ? out.value
                    : JSON.stringify(out.value);
              }
            }
          }
        }
      }

      if (managed) {
        if (!openrouterCostUsd) {
          openrouterCostUsd = await fetchOpenRouterGenerationCostUsd(generationId);
        }
        managedBilling = await recordManagedAIUsage({
          provider: MANAGED_OPENROUTER_PROVIDER,
          model: effectiveModel,
          generationId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          openrouterCostUsd,
          outputMode: outputSchema ? "structured" : "text",
          ctx,
        });
      }

      // 7. Memory: save new messages (user input + assistant response)
      if (memoryConfig.mode !== "none" && ctx.sql && finalContent) {
        const toSave: Array<{ role: string; content: string; metadata?: Record<string, any> }> = [];

        if (hasMessages && inputMessages.length > 0) {
          const lastUserMsg = inputMessages[inputMessages.length - 1];
          if (lastUserMsg?.role === "user") {
            toSave.push({
              role: "user",
              content: typeof lastUserMsg.content === "string"
                ? lastUserMsg.content
                : JSON.stringify(lastUserMsg.content),
            });
          }
        } else if (prompt) {
          toSave.push({ role: "user", content: prompt });
        }

        toSave.push({
          role: "assistant",
          content: finalContent,
          metadata: {
            provider: providerId,
            model,
            tokens: usage.totalTokens,
            steps: stepLog.length,
            tools_used: stepLog.filter(s => s.type === "tool").flatMap(s => s.tools || []),
            output_mode: outputSchema ? "structured" : "text",
          },
        });

        await saveToMemory(ctx.sql, memoryConfig, toSave).catch((err) => {
          logger.warn(`[Agent] Failed to save memory: ${err.message}`);
        });
      }

      return {
        content: finalContent,
        // In structured mode, the object is the primary output for downstream nodes
        ...(structuredOutput !== undefined ? { object: structuredOutput } : {}),
        messages: responseMessages,
        steps: stepLog,
        session_id: memoryConfig.mode !== "none" ? (session_id || ctx.context.currentUser?.id) : undefined,
        memory_mode: memoryConfig.mode,
        output_mode: outputSchema ? "structured" : "text",
        usage: {
          prompt_tokens: usage.inputTokens,
          completion_tokens: usage.outputTokens,
          total_tokens: usage.totalTokens,
        },
        ...(managedBilling ? { managed_ai_billing: managedBilling } : {}),
      };
    } catch (error: any) {
      userLogAI.providerError(providerId, model, error.message);
      if (managed && isManagedAIModelAvailabilityError(error)) {
        throw managedAIModelAvailabilityError(String(effectiveModel || model || ""), error);
      }
      throw error;
    } finally {
      if (workspaceBindingApplied) {
        ctx.context.currentUser = userSnapshot;
      }
    }
  },
});
