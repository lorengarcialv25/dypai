import { buildComputeArtifact, type BuildComputeArtifactInput } from "./artifact";
import type { ComputeArtifact, ComputeArtifactManifest, ComputeLimits } from "./contracts";

interface WorkflowNode {
  id?: unknown;
  node_type?: unknown;
  parameters?: unknown;
}

interface WorkflowCode {
  nodes?: unknown;
}

export interface CompileWorkflowArtifactsInput {
  projectId: string;
  endpointId: string;
  workflow: WorkflowCode;
  createdAt?: string;
  limits?: Partial<ComputeLimits>;
  resolveCapabilities?: (
    node: WorkflowNode,
    code: string,
  ) => ComputeArtifactManifest["capabilities"];
}

/**
 * Control-plane helper. Capability resolution is explicit: this function does
 * not classify JavaScript as safe and never grants permissions by searching
 * source text.
 */
export function compileWorkflowJavaScriptArtifacts(input: CompileWorkflowArtifactsInput): ComputeArtifact[] {
  if (!Array.isArray(input.workflow.nodes)) return [];
  const artifacts: ComputeArtifact[] = [];
  const seenNodeIds = new Set<string>();

  for (const rawNode of input.workflow.nodes) {
    if (!rawNode || typeof rawNode !== "object") continue;
    const node = rawNode as WorkflowNode;
    if (node.node_type !== "javascript_code") continue;
    const nodeId = typeof node.id === "string" ? node.id.trim() : "";
    if (!nodeId) throw new Error("javascript_code node is missing an id");
    if (seenNodeIds.has(nodeId)) throw new Error(`Duplicate javascript_code node id: ${nodeId}`);
    seenNodeIds.add(nodeId);

    const parameters = node.parameters && typeof node.parameters === "object"
      ? node.parameters as Record<string, unknown>
      : {};
    const code = parameters.code;
    if (typeof code !== "string" || !code.trim()) throw new Error(`javascript_code node ${nodeId} has no code`);
    const timeoutMs = typeof parameters.timeout_ms === "number" && Number.isFinite(parameters.timeout_ms)
      ? Math.max(100, Math.min(30_000, Math.trunc(parameters.timeout_ms)))
      : undefined;

    const artifactInput: BuildComputeArtifactInput = {
      projectId: input.projectId,
      endpointId: input.endpointId,
      nodeId,
      userCode: code,
      capabilities: input.resolveCapabilities?.(node, code) || [],
      limits: timeoutMs === undefined ? input.limits : { ...input.limits, wallTimeMs: timeoutMs },
      createdAt: input.createdAt,
    };
    artifacts.push(buildComputeArtifact(artifactInput));
  }

  return artifacts;
}
