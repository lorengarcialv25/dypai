/**
 * Compile-time validation for agent steps: every name in `tool_ids` must refer
 * to an endpoint marked `is_tool` in the same backend snapshot.
 */
import type { WorkflowIR, WorkflowStepIR } from "@dypai-ai/workflow-core";
import type { BackendDiagnostic } from "./types";
import type { EffectiveBackendSnapshot } from "./effectiveWorkflows";

const WORKSPACE_TOOL_PREFIX = "workspace-";

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

function readLegacyAgentRecord(step: WorkflowStepIR): Record<string, unknown> | null {
  if (step.node !== "legacy.workflow") return null;
  const legacy = step.config.legacyNode;
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return null;

  const record = legacy as Record<string, unknown>;
  const nodeType = record.type ?? record.node_type;
  if (nodeType !== "agent") return null;
  return record;
}

function agentParamsFromLegacyStep(step: WorkflowStepIR): Record<string, unknown> {
  const record = readLegacyAgentRecord(step);
  if (!record) return {};

  const params = record.parameters;
  if (params && typeof params === "object" && !Array.isArray(params)) {
    return params as Record<string, unknown>;
  }
  return record;
}

function agentToolIdsFromLegacyStep(step: WorkflowStepIR): string[] {
  const record = readLegacyAgentRecord(step);
  if (!record) return [];

  const params = agentParamsFromLegacyStep(step);
  return normalizeStringList(record.tool_ids ?? params.tool_ids);
}

function agentActiveWorkspaceFromLegacyStep(step: WorkflowStepIR): unknown {
  const record = readLegacyAgentRecord(step);
  if (!record) return undefined;

  const params = agentParamsFromLegacyStep(step);
  return record.active_workspace_id ?? params.active_workspace_id;
}

function usesWorkspaceTools(toolNames: string[]): boolean {
  return toolNames.some((name) => name.startsWith(WORKSPACE_TOOL_PREFIX));
}

function hasActiveWorkspaceBinding(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.value === "string") return record.value.trim().length > 0;
    if (record.kind === "ref" || record.type === "ref") return true;
  }
  return false;
}

export function buildToolEndpointNameIndex(snapshot: EffectiveBackendSnapshot): Set<string> {
  const names = new Set<string>();

  for (const entry of snapshot.effectiveEntries) {
    const compileMeta = snapshot.compileMetaByFile.get(entry.file);
    const shadowMeta = snapshot.shadowMetaByFile.get(entry.file)
      ?? (entry.shadowed?.file ? snapshot.shadowMetaByFile.get(entry.shadowed.file) : undefined);

    const isTool = compileMeta?.definition?.endpoint?.isTool === true
      || shadowMeta?.is_tool === true;

    if (!isTool) continue;
    names.add(entry.name);
  }

  return names;
}

export function validateWorkflowAgentTools(
  workflow: WorkflowIR,
  knownToolNames: Set<string>,
  ctx: { file: string; endpoint: string },
): BackendDiagnostic[] {
  const diagnostics: BackendDiagnostic[] = [];

  for (const step of workflow.steps) {
    const toolNames = agentToolIdsFromLegacyStep(step);
    if (!toolNames.length) continue;

    for (const toolName of toolNames) {
      if (knownToolNames.has(toolName)) continue;

      diagnostics.push({
        severity: "error",
        rule: "agent_tool_not_found",
        endpoint: ctx.endpoint,
        file: ctx.file,
        message: (
          `Agent step '${step.id}' references tool '${toolName}', but no is_tool `
          + "endpoint with that name exists in this project snapshot."
        ),
        fix_hint: (
          `Mark an endpoint as a tool (flow.tool() or YAML tool: true) named '${toolName}', `
          + "or fix the tools: [...] list in the agent() step."
        ),
      });
    }

    if (usesWorkspaceTools(toolNames) && !hasActiveWorkspaceBinding(agentActiveWorkspaceFromLegacyStep(step))) {
      diagnostics.push({
        severity: "error",
        rule: "agent_workspace_binding_missing",
        endpoint: ctx.endpoint,
        file: ctx.file,
        message: (
          `Agent step '${step.id}' uses workspace tools (${toolNames.filter((n) => n.startsWith(WORKSPACE_TOOL_PREFIX)).join(", ")}), `
          + "but activeWorkspace / active_workspace_id is not configured."
        ),
        fix_hint: (
          "Create a workspace step, then bind it with .agent({ activeWorkspace: ref.step('workspace', 'workspace_id'), tools: [...] })."
        ),
      });
    }
  }

  return diagnostics;
}

export function validateSnapshotAgentTools(
  snapshot: EffectiveBackendSnapshot,
): BackendDiagnostic[] {
  const knownToolNames = buildToolEndpointNameIndex(snapshot);
  const diagnostics: BackendDiagnostic[] = [];

  for (const entry of snapshot.effectiveEntries) {
    diagnostics.push(
      ...validateWorkflowAgentTools(entry.workflow, knownToolNames, {
        file: entry.file,
        endpoint: entry.name,
      }),
    );
  }

  return diagnostics;
}
