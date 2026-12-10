export interface DebugComputeReference {
  artifactHash: string;
  nodeId: string;
}

export interface DebugComputeRegistryRow {
  artifact_hash: string;
  status: string;
  manifest: unknown;
}

export const COMPUTE_IDENTITY_ERROR = "compute_identity";

/**
 * Ownership / registry failures for debug Compute. Mapped to HTTP 422.
 * Missing a live `system.endpoints` row is not this class — debug may run
 * against an unpublished endpoint once the artifact itself is valid.
 */
export class DebugComputeIdentityError extends Error {
  readonly errorCategory = COMPUTE_IDENTITY_ERROR;

  constructor(message: string) {
    super(message);
    this.name = "DebugComputeIdentityError";
  }
}

const LIVE_ENDPOINT_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only a real live UUID is safe as debug `workflow_id`. Draft overlay ids are `draft:…`. */
export function liveEndpointUuid(id: unknown): string | undefined {
  if (typeof id !== "string") return undefined;
  const trimmed = id.trim();
  if (!trimmed || trimmed.startsWith("draft:")) return undefined;
  return LIVE_ENDPOINT_UUID.test(trimmed) ? trimmed : undefined;
}

export function debugComputeWorkflowIdFromResolvedEndpoint(
  endpoint: { id?: unknown } | null | undefined,
): string | undefined {
  return liveEndpointUuid(endpoint?.id);
}

export function assertRequestedEndpointOwnsCompute(
  requestedEndpointName: string,
  artifactEndpointName: string,
): void {
  if (requestedEndpointName && requestedEndpointName !== artifactEndpointName) {
    throw new DebugComputeIdentityError(
      "Requested debug endpoint does not own the Compute artifact",
    );
  }
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

/**
 * Collect immutable Compute bindings from the hot-path node parameters.
 * Debug payloads can be ad-hoc and have no bindings; once a binding is
 * present, however, its ownership must be recovered from the registry rather
 * than from a caller-provided endpoint label.
 */
export function collectDebugComputeReferences(workflow: unknown): DebugComputeReference[] {
  const value = asRecord(workflow);
  const nodes = Array.isArray(value.nodes) ? value.nodes : [];
  const references: DebugComputeReference[] = [];
  const hashes = new Set<string>();

  for (const rawNode of nodes) {
    const node = asRecord(rawNode);
    if (node.node_type !== "javascript_code") continue;
    const nodeId = typeof node.id === "string" ? node.id.trim() : "";
    const parameters = asRecord(node.parameters);
    const reference = asRecord(parameters.compute_artifact);
    const artifactHash = typeof reference.artifactHash === "string"
      ? reference.artifactHash.trim()
      : "";
    if (!artifactHash) continue;
    if (!nodeId || !/^[a-f0-9]{64}$/.test(artifactHash) || hashes.has(artifactHash)) {
      throw new DebugComputeIdentityError(
        "Invalid or duplicate Compute artifact binding in debug workflow",
      );
    }
    hashes.add(artifactHash);
    references.push({ artifactHash, nodeId });
  }

  return references;
}

/**
 * Validate registry ownership for a debug workflow and return the only
 * endpoint identity it is allowed to use. Mixed/missing/stale artifacts fail
 * closed; the caller must never fall back to `admin-debug` in that case.
 */
export function validateDebugComputeIdentity(
  references: DebugComputeReference[],
  rows: DebugComputeRegistryRow[],
  projectId: string,
): { endpointName: string } | null {
  if (!references.length) return null;
  if (rows.length !== references.length) {
    throw new DebugComputeIdentityError(
      "Compute artifact registry binding is missing for debug workflow",
    );
  }

  const byHash = new Map(rows.map((row) => [row.artifact_hash, row]));
  const endpointNames = new Set<string>();
  for (const reference of references) {
    const row = byHash.get(reference.artifactHash);
    const manifest = asRecord(row?.manifest);
    const endpointName = typeof manifest.endpointId === "string" ? manifest.endpointId.trim() : "";
    if (
      !row
      || row.status !== "ready"
      || manifest.artifactHash !== reference.artifactHash
      || manifest.projectId !== projectId
      || manifest.nodeId !== reference.nodeId
      || !endpointName
    ) {
      throw new DebugComputeIdentityError(
        "Compute artifact ownership mismatch in debug workflow",
      );
    }
    endpointNames.add(endpointName);
  }

  if (endpointNames.size !== 1) {
    throw new DebugComputeIdentityError(
      "Debug workflow mixes Compute artifacts from different endpoints",
    );
  }
  return { endpointName: [...endpointNames][0]! };
}

export type DebugComputeBinding = {
  computeIdentity: { endpointName: string } | null;
  workflowId?: string;
  endpointName: string;
};

/**
 * Bind a debug payload to Compute ownership. A missing live/draft endpoint
 * is not a failure: workflowId is omitted and the artifact name still owns
 * the run. Registry/ownership problems throw DebugComputeIdentityError.
 */
export async function bindDebugComputeIdentity(input: {
  workflow: unknown;
  projectId: string;
  requestedEndpointName?: string;
  loadRegistry: (hashes: string[]) => Promise<DebugComputeRegistryRow[]>;
  resolveEndpoint: (name: string) => Promise<{ id?: unknown } | null>;
}): Promise<DebugComputeBinding> {
  const references = collectDebugComputeReferences(input.workflow);
  const requestedEndpointName = (input.requestedEndpointName || "").trim();
  if (!references.length) {
    return {
      computeIdentity: null,
      endpointName: requestedEndpointName || "admin-debug",
    };
  }

  const hashes = references.map((reference) => reference.artifactHash);
  const rows = await input.loadRegistry(hashes);
  const computeIdentity = validateDebugComputeIdentity(references, rows, input.projectId);
  if (!computeIdentity) {
    return {
      computeIdentity: null,
      endpointName: requestedEndpointName || "admin-debug",
    };
  }

  assertRequestedEndpointOwnsCompute(requestedEndpointName, computeIdentity.endpointName);
  const resolved = await input.resolveEndpoint(computeIdentity.endpointName);
  return {
    computeIdentity,
    workflowId: debugComputeWorkflowIdFromResolvedEndpoint(resolved),
    endpointName: computeIdentity.endpointName,
  };
}
