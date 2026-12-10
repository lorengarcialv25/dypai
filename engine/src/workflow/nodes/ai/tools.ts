import { orchestrator } from "../../orchestrator";
import { yieldWorkWhile } from "../../../core/work-slot";
import { getSettings } from "../../../core/config";
import { currentProjectId, isDraftMode } from "../../../core/current-project";
import { resolveEndpointByNameOrIdWithDrafts } from "../../../core/draft-overlay";
import { getEndpointExecutableWorkflow, type EndpointRowLike } from "../../../core/workflow-executable";
import { logger } from "../../../core/logger";
import { buildTriggerIdentity } from "../../execution-identity";
import type { NodeExecutionContext } from "../types";

// ─── Types ──────────────────────────────────────────────────────────

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, any>;
      required?: string[];
    };
  };
}

export interface ToolEndpoint extends EndpointRowLike {
  id: string;
  name: string;
  description: string | null;
  tool_description: string | null;
  input: Record<string, any> | null;
  is_active: boolean;
}

// ─── Constants ──────────────────────────────────────────────────────

const DEFAULT_MAX_DEPTH = 3;

// ─── Resolve tool endpoints from DB ─────────────────────────────────

async function resolveLiveToolEndpoints(
  toolIds: string[],
  ctx: NodeExecutionContext
): Promise<ToolEndpoint[]> {
  return await ctx.sql`
    SELECT id, name, description, tool_description, input,
           workflow, workflow_source, workflow_registry_versions, workflow_code,
           is_active
    FROM system.endpoints
    WHERE is_tool = true
      AND is_active = true
      AND (id::text = ANY(${toolIds}) OR name = ANY(${toolIds}))
  `;
}

async function resolveDraftToolEndpoints(toolIds: string[]): Promise<ToolEndpoint[]> {
  const rows: ToolEndpoint[] = [];
  const seen = new Set<string>();

  for (const toolId of toolIds) {
    const endpoint = await resolveEndpointByNameOrIdWithDrafts(toolId);
    if (!endpoint || endpoint.is_tool !== true || endpoint.is_active === false) continue;

    const key = String(endpoint.id || endpoint.name);
    if (seen.has(key)) continue;
    seen.add(key);

    rows.push({
      id: String(endpoint.id),
      name: String(endpoint.name),
      description: endpoint.description ?? null,
      tool_description: endpoint.tool_description ?? null,
      input: endpoint.input ?? null,
      workflow: endpoint.workflow ?? null,
      workflow_source: endpoint.workflow_source ?? null,
      workflow_registry_versions: endpoint.workflow_registry_versions ?? {},
      workflow_code: endpoint.workflow_code ?? null,
      is_active: endpoint.is_active !== false,
    });
  }

  return rows;
}

export async function resolveToolEndpoints(
  toolIds: string[],
  ctx: NodeExecutionContext
): Promise<{ endpoints: Map<string, ToolEndpoint>; definitions: ToolDefinition[] }> {
  if (toolIds.length === 0) {
    return { endpoints: new Map(), definitions: [] };
  }

  const rows = isDraftMode()
    ? await resolveDraftToolEndpoints(toolIds)
    : await resolveLiveToolEndpoints(toolIds, ctx);

  if (rows.length === 0) {
    logger.warn("[AgentTool] No configured tools resolved", {
      draftMode: isDraftMode(),
      projectId: currentProjectId(),
      requestedTools: toolIds,
    });
  }

  const endpoints = new Map<string, ToolEndpoint>();
  const definitions: ToolDefinition[] = [];

  for (const row of rows) {
    const inputSchema = row.input && typeof row.input === "object" ? row.input : {};
    const properties = inputSchema.properties || {};

    endpoints.set(row.name, row);

    // Solo incluir required si tiene elementos (Gemini rechaza required: [])
    const required = Array.isArray(inputSchema.required) && inputSchema.required.length > 0
      ? inputSchema.required
      : undefined;

    definitions.push({
      type: "function",
      function: {
        name: row.name,
        description: row.tool_description || row.description || `Ejecuta la herramienta ${row.name}`,
        parameters: {
          type: "object",
          properties,
          ...(required ? { required } : {}),
        },
      },
    });
  }

  return { endpoints, definitions };
}

// ─── Execute a tool workflow ────────────────────────────────────────
// Called by the Vercel AI SDK tool execute() function in agent.ts

export async function executeToolWorkflow(
  toolName: string,
  args: Record<string, any>,
  endpoint: ToolEndpoint,
  ctx: NodeExecutionContext
): Promise<any> {
  if (ctx.abortSignal?.aborted) {
    throw (ctx.abortSignal.reason instanceof Error
      ? ctx.abortSignal.reason
      : new Error("Workflow execution was aborted."));
  }

  const currentUser = ctx.context.currentUser || {};
  const depth = Number(currentUser.agent_workflow_depth || 0);
  const stack: string[] = Array.isArray(currentUser.agent_workflow_stack)
    ? currentUser.agent_workflow_stack
    : [];

  // Protección anti-recursión
  if (stack.includes(endpoint.id)) {
    throw new Error(`Recursión detectada: '${toolName}' ya está en la cadena de ejecución.`);
  }
  if (depth >= DEFAULT_MAX_DEPTH) {
    throw new Error(`Profundidad máxima de tools alcanzada (${DEFAULT_MAX_DEPTH}).`);
  }

  const settings = getSettings();
  // Compute ownership must follow the CHILD endpoint, not the caller's. A plain
  // spread of `currentUser` would inherit the parent's artifact_endpoint_id and
  // every artifact-bound node in the tool would 403 against its own manifest.
  const childUser = buildTriggerIdentity({
    base: {
      ...currentUser,
      agent_workflow_depth: depth + 1,
      agent_workflow_stack: [...stack, currentUser.workflow_id].filter(Boolean),
    },
    artifactEndpointId: endpoint.name,
    endpointName: endpoint.name,
    triggerSource: "agent_tool",
    workflowId: endpoint.id,
  });

  logger.info(`[AgentTool] Executing '${toolName}' (depth=${depth + 1}) with args: ${JSON.stringify(args)}, user_id: ${childUser.id || "unknown"}`);

  // Security: strip any user_id / current_user_id from agent args.
  // The agent MUST NOT be able to impersonate other users.
  // The real user identity is always from the JWT (childUser.id).
  const sanitizedArgs = { ...args };
  delete sanitizedArgs.user_id;
  delete sanitizedArgs.current_user_id;
  delete sanitizedArgs.current_user;
  delete sanitizedArgs.workspace_id;

  // El padre espera al hijo: suelta su cocinero mientras tanto — la cadena
  // entera usa UN hueco de trabajo (capacidad Fase 2; la herencia del gate de
  // admisión ya llegó en la Fase 1).
  const result = await yieldWorkWhile(() => orchestrator.executeWorkflow(
    getEndpointExecutableWorkflow(endpoint),
    sanitizedArgs,
    childUser,
    currentProjectId(),
    endpoint.id,
    { abortSignal: ctx.abortSignal }
  ));

  logger.info(`[AgentTool] '${toolName}' completed. Result type: ${Array.isArray(result) ? `array[${result.length}]` : typeof result}`);

  return {
    ok: true,
    tool: toolName,
    workflow_id: endpoint.id,
    output: result,
  };
}
