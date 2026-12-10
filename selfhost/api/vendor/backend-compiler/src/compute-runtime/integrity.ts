import { createHash, timingSafeEqual } from "node:crypto";
import { computeArtifactIdentityHash } from "./artifact";
import type { ComputeArtifact } from "./contracts";

const digest = (value: string) => createHash("sha256").update(value).digest();

export function verifyArtifactIntegrity(artifact: ComputeArtifact): void {
  const expectedSource = Buffer.from(artifact.manifest.sourceHash, "hex");
  const actualSource = digest(artifact.source);
  if (expectedSource.length !== actualSource.length || !timingSafeEqual(expectedSource, actualSource)) {
    throw new Error("Compute artifact source hash mismatch");
  }
  const expectedArtifact = Buffer.from(artifact.manifest.artifactHash, "hex");
  const actualArtifact = Buffer.from(computeArtifactIdentityHash(artifact.manifest), "hex");
  if (expectedArtifact.length !== actualArtifact.length || !timingSafeEqual(expectedArtifact, actualArtifact)) {
    throw new Error("Compute artifact identity hash mismatch");
  }
}
