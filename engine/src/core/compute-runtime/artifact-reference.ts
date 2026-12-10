import { z } from "zod";
import {
  COMPUTE_RUNTIME,
  computeCapabilitySchema,
  computeHttpAllowedHostSchema,
  computeLimitsSchema,
  type ComputeArtifact,
} from "./contracts";

export const computeArtifactReferenceSchema = z.object({
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  runtime: z.literal(COMPUTE_RUNTIME),
  capabilities: z.array(computeCapabilitySchema),
  httpAllowedHosts: z.array(computeHttpAllowedHostSchema).max(32).default([]),
  limits: computeLimitsSchema,
}).strict();

export type ComputeArtifactReference = z.infer<typeof computeArtifactReferenceSchema>;
export type ComputeArtifactReferenceMap = Record<string, ComputeArtifactReference>;

export function computeArtifactReference(artifact: ComputeArtifact): ComputeArtifactReference {
  return computeArtifactReferenceSchema.parse({
    artifactHash: artifact.manifest.artifactHash,
    sourceHash: artifact.manifest.sourceHash,
    runtime: artifact.manifest.runtime,
    capabilities: artifact.manifest.capabilities,
    httpAllowedHosts: artifact.manifest.httpAllowedHosts || [],
    limits: artifact.manifest.limits,
  });
}

/**
 * Stores the same reference in workflow metadata (versioning/GC) and in each
 * node's parameters (zero-query execution hot path).
 */
export function attachComputeArtifactReferences(
  workflowCode: Record<string, unknown>,
  artifacts: ComputeArtifact[],
): Record<string, unknown> {
  const references = Object.fromEntries(
    artifacts.map((artifact) => [artifact.manifest.nodeId, computeArtifactReference(artifact)]),
  );
  const existingMetadata = workflowCode.metadata && typeof workflowCode.metadata === "object" && !Array.isArray(workflowCode.metadata)
    ? workflowCode.metadata as Record<string, unknown>
    : {};
  const rawNodes = Array.isArray(workflowCode.nodes) ? workflowCode.nodes : [];
  const seen = new Set<string>();
  const nodes = rawNodes.map((rawNode) => {
    if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) return rawNode;
    const node = rawNode as Record<string, unknown>;
    const nodeId = typeof node.id === "string" ? node.id : "";
    const reference = references[nodeId];
    if (!reference) return node;
    seen.add(nodeId);
    const parameters = node.parameters && typeof node.parameters === "object" && !Array.isArray(node.parameters)
      ? node.parameters as Record<string, unknown>
      : {};
    return {
      ...node,
      parameters: { ...parameters, compute_artifact: reference },
    };
  });
  const missing = Object.keys(references).filter((nodeId) => !seen.has(nodeId));
  if (missing.length) throw new Error(`Compute artifacts reference missing workflow nodes: ${missing.join(", ")}`);

  return {
    ...workflowCode,
    nodes,
    metadata: {
      ...existingMetadata,
      compute_artifacts: references,
    },
  };
}
