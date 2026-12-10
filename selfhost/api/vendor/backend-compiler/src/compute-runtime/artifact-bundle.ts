import { createHash } from "node:crypto";
import { computeArtifactSchema, type ComputeArtifact } from "./contracts";
import { verifyArtifactIntegrity } from "./integrity";

export const COMPUTE_ARTIFACT_BUNDLE_VERSION = 1 as const;
export const COMPUTE_ARTIFACT_BUNDLE_FORMAT = "source-v1" as const;

// createdAt is deliberately excluded from artifact identity. Normalising it
// makes retries produce exactly the same bytes for the same artifactHash.
const CANONICAL_CREATED_AT = "1970-01-01T00:00:00.000Z";

export interface EncodedComputeArtifactBundle {
  artifactHash: string;
  bundleHash: string;
  bytes: Uint8Array;
  format: typeof COMPUTE_ARTIFACT_BUNDLE_FORMAT;
  manifest: ComputeArtifact["manifest"];
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function sha256Hex(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertSha256(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`${label} must be a lowercase SHA-256 hash`);
}

export function encodeComputeArtifactBundle(artifactInput: ComputeArtifact): EncodedComputeArtifactBundle {
  const artifact = computeArtifactSchema.parse(artifactInput);
  verifyArtifactIntegrity(artifact);
  const canonicalArtifact: ComputeArtifact = {
    manifest: { ...artifact.manifest, createdAt: CANONICAL_CREATED_AT },
    source: artifact.source,
  };
  const bytes = new TextEncoder().encode(stableJson({
    artifact: canonicalArtifact,
    format: COMPUTE_ARTIFACT_BUNDLE_FORMAT,
    version: COMPUTE_ARTIFACT_BUNDLE_VERSION,
  }));
  return {
    artifactHash: artifact.manifest.artifactHash,
    bundleHash: sha256Hex(bytes),
    bytes,
    format: COMPUTE_ARTIFACT_BUNDLE_FORMAT,
    manifest: canonicalArtifact.manifest,
  };
}

export function decodeComputeArtifactBundle(
  bytes: Uint8Array,
  expectedArtifactHash?: string,
  expectedBundleHash?: string,
): ComputeArtifact {
  if (expectedArtifactHash) assertSha256(expectedArtifactHash, "expectedArtifactHash");
  if (expectedBundleHash) {
    assertSha256(expectedBundleHash, "expectedBundleHash");
    if (sha256Hex(bytes) !== expectedBundleHash) throw new Error("Compute artifact bundle hash mismatch");
  }

  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("Compute artifact bundle is not valid JSON");
  }
  if (!input || typeof input !== "object") throw new Error("Compute artifact bundle has an invalid envelope");
  const envelope = input as Record<string, unknown>;
  if (envelope.version !== COMPUTE_ARTIFACT_BUNDLE_VERSION || envelope.format !== COMPUTE_ARTIFACT_BUNDLE_FORMAT) {
    throw new Error("Compute artifact bundle version or format is unsupported");
  }

  const artifact = computeArtifactSchema.parse(envelope.artifact);
  verifyArtifactIntegrity(artifact);
  if (expectedArtifactHash && artifact.manifest.artifactHash !== expectedArtifactHash) {
    throw new Error("Compute artifact bundle identity mismatch");
  }
  return artifact;
}

export function computeArtifactObjectKey(artifactHash: string): string {
  assertSha256(artifactHash, "artifactHash");
  return `compute/v1/sha256/${artifactHash.slice(0, 2)}/${artifactHash}/bundle.source-v1.json`;
}
