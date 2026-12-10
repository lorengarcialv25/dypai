import { buildComputeArtifact } from "./artifact";
import { createComputeCapabilityToken, type CreateComputeCapabilityTokenInput } from "./capability-token";
import { computeArtifactReferenceSchema } from "./artifact-reference";
import { ComputeRuntimeLabClient } from "./client";
import {
  COMPUTE_PROTOCOL_VERSION,
  normalizeComputeLimits,
  type ComputeLimits,
  type ComputeResult,
} from "./contracts";
import { effectiveComputeLimits } from "./plan-limits";

export interface ExecuteComputeJavaScriptInput {
  projectId: string;
  endpointId: string;
  nodeId: string;
  code: string;
  data: unknown;
  input: unknown;
  automation?: unknown;
  nodes: Record<string, unknown>;
  env: Record<string, string>;
  secrets: Record<string, string>;
  /** Secret names statically referenced by the immutable node source. */
  referencedSecretNames?: string[];
  user: {
    id: string | null;
    role: string | null;
    email?: string;
  };
  draft: boolean;
  timeoutMs: number;
  /**
   * Compute limits derived from the project's size (plan_config). Composed with
   * the artifact's declaration ("declara el código, capa el plan") so an upsize
   * takes effect on the next invocation without republishing the backend.
   */
  planLimits?: Partial<ComputeLimits>;
  invocationId?: string;
  artifactReference?: unknown;
  rpc?: {
    url: string;
    signingSecret: string;
    budgets: CreateComputeCapabilityTokenInput["budgets"];
    depth?: number;
    /** Root request correlation, signed into the capability grant. */
    requestId?: string | null;
  };
}

export interface ComputeJavaScriptExecution {
  artifactHash: string;
  artifactCreated: boolean;
  limits: ComputeLimits;
  result: ComputeResult;
}

const validEmail = (value: string | undefined): value is string =>
  typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

/**
 * Development data-plane bridge. Production will compile these artifacts when
 * an endpoint is published; the lab intentionally compiles JIT so a local
 * engine can exercise the Kubernetes runner without changing the publisher.
 */
export async function executeComputeJavaScript(
  input: ExecuteComputeJavaScriptInput,
  client: Pick<ComputeRuntimeLabClient, "deploy" | "invoke"> = new ComputeRuntimeLabClient(),
): Promise<ComputeJavaScriptExecution> {
  const reference = input.artifactReference == null
    ? null
    : computeArtifactReferenceSchema.parse(input.artifactReference);
  let artifactHash: string;
  let artifactCreated = false;
  let limits: ComputeLimits;

  if (reference) {
    artifactHash = reference.artifactHash;
    // The manifest is the declaration; the plan is the cap. Existing artifacts
    // declare the platform defaults (the DSL could not declare limits), so the
    // plan vector is what actually raises their budget.
    limits = effectiveComputeLimits(reference.limits, input.planLimits);
  } else {
    const wallTimeMs = Math.min(Math.max(Math.trunc(input.timeoutMs), 100), 30_000);
    const cpuHardMs = Math.min(wallTimeMs, 5_000);
    limits = normalizeComputeLimits({
      wallTimeMs,
      cpuSoftMs: Math.min(1_000, cpuHardMs),
      cpuHardMs,
    });
    const artifact = buildComputeArtifact({
      projectId: input.projectId,
      endpointId: input.endpointId,
      nodeId: input.nodeId,
      userCode: input.code,
      capabilities: [],
      limits,
    });
    const deployed = await client.deploy(artifact);
    artifactHash = artifact.manifest.artifactHash;
    artifactCreated = deployed.created;
  }

  const invocationId = input.invocationId || crypto.randomUUID();
  const helperCapabilities = reference?.capabilities.filter((capability) => capability !== "secrets.read") || [];
  if (helperCapabilities.length && !input.rpc) {
    throw new Error("Compute artifact requires RPC capabilities but no RPC grant configuration is available");
  }
  const rpc = helperCapabilities.length && input.rpc
    ? {
        url: input.rpc.url,
        token: createComputeCapabilityToken(input.rpc.signingSecret, {
          projectId: input.projectId,
          endpointId: input.endpointId,
          nodeId: input.nodeId,
          artifactHash,
          invocationId,
          requestId: input.rpc.requestId,
          userId: input.user.id,
          userRole: input.user.role,
          capabilities: reference!.capabilities,
          httpAllowedHosts: reference!.httpAllowedHosts,
          budgets: input.rpc.budgets,
          depth: input.rpc.depth,
          ttlSeconds: Math.ceil(limits.wallTimeMs / 1000) + 15,
        }),
        budgets: input.rpc.budgets,
      }
    : undefined;
  const referencedSecretNames = new Set(input.referencedSecretNames || []);
  const scopedSecrets = Object.fromEntries(
    Object.entries(input.secrets).filter(([name]) => referencedSecretNames.has(name)),
  );

  const result = await client.invoke({
    protocolVersion: COMPUTE_PROTOCOL_VERSION,
    artifactHash,
    identity: {
      invocationId,
      projectId: input.projectId,
      endpointId: input.endpointId,
      nodeId: input.nodeId,
      userId: input.user.id,
      userRole: input.user.role,
      ...(validEmail(input.user.email) ? { userEmail: input.user.email } : {}),
      draft: input.draft,
    },
    limits,
    data: input.data,
    input: input.input,
    automation: input.automation,
    nodes: input.nodes,
    env: input.env,
    // Secrets are data, not an RPC helper: never serialize them into the
    // sandbox unless the immutable artifact explicitly declares access.
    secrets: reference?.capabilities.includes("secrets.read") ? scopedSecrets : {},
    // Why a secret is absent, so the harness can say which of the three fixes
    // applies: declare the capability, name the secret literally in the step,
    // or configure it in the project. Names only — no values.
    secretsAccess: {
      granted: reference?.capabilities.includes("secrets.read") === true,
      referenced: [...referencedSecretNames],
    },
    ...(rpc ? { rpc } : {}),
  });

  return {
    artifactHash,
    artifactCreated,
    limits,
    result,
  };
}
