/**
 * Execution identity helpers.
 *
 * Two different "endpoint" concepts live on the same identity object:
 * - `endpoint_name` — route / telemetry label (may be prefixed, e.g. logs)
 * - `artifact_endpoint_id` — canonical `system.endpoints.name` used for Compute
 *   artifact ownership. Must match `manifest.endpointId` exactly.
 *
 * Never derive Compute ownership from a route prefix or a UUID.
 */

export const ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE =
  "ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE";

export const WEBHOOK_ENDPOINT_IDENTITY_UNAVAILABLE =
  "WEBHOOK_ENDPOINT_IDENTITY_UNAVAILABLE";

export type TriggerIdentityBase = Record<string, unknown>;

export type BuildTriggerIdentityInput = {
  /** Existing identity fields (user id/role/email/…). */
  base?: TriggerIdentityBase;
  /**
   * Canonical endpoint name (`system.endpoints.name` / `manifest.endpointId`).
   * Required — callers must fail closed before invoking this if unknown.
   */
  artifactEndpointId: string;
  /**
   * Telemetry / route label. Defaults to the canonical artifact id.
   * Webhooks may keep a distinct job label separately from this field.
   */
  endpointName?: string;
  triggerSource?: string;
  executionId?: string;
  requestId?: string;
  workflowId?: string;
};

function asRecord(value: unknown): TriggerIdentityBase {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as TriggerIdentityBase)
    : {};
}

export function requireArtifactEndpointId(value: unknown): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    throw new Error(ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE);
  }
  return trimmed;
}

/**
 * Build a trigger identity with an explicit Compute ownership id.
 * Prefer this over hand-rolling `{ endpoint_name: ... }` at each trigger site.
 */
export function buildTriggerIdentity(input: BuildTriggerIdentityInput): TriggerIdentityBase {
  const artifactEndpointId = requireArtifactEndpointId(input.artifactEndpointId);
  const endpointName =
    typeof input.endpointName === "string" && input.endpointName.trim()
      ? input.endpointName.trim()
      : artifactEndpointId;

  return {
    ...asRecord(input.base),
    endpoint_name: endpointName,
    artifact_endpoint_id: artifactEndpointId,
    ...(input.triggerSource ? { trigger_source: input.triggerSource } : {}),
    ...(input.executionId ? { execution_id: input.executionId } : {}),
    ...(input.requestId ? { request_id: input.requestId } : {}),
    ...(input.workflowId ? { workflow_id: input.workflowId } : {}),
  };
}

/**
 * Resolve the Compute ownership id from a runtime identity.
 * Returns "" when missing — callers that need it must fail closed.
 */
export function resolveArtifactEndpointId(currentUser: unknown): string {
  const identity = asRecord(currentUser);
  const artifact = typeof identity.artifact_endpoint_id === "string"
    ? identity.artifact_endpoint_id.trim()
    : "";
  return artifact;
}

export function bindWorkflowExecutionIdentity(
  currentUser: unknown,
  workflowId: string,
  executionId: string,
): Record<string, unknown> {
  const identity = asRecord(currentUser);

  return {
    ...identity,
    // These two values describe the execution being started, so they must be
    // derived from the orchestrator rather than trusted from a caller payload.
    workflow_id: workflowId,
    execution_id: executionId,
  };
}
