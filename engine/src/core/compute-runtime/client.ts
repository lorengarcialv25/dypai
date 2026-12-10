import { createHash } from "node:crypto";
import { timingSafeEqual } from "node:crypto";
import { computeArtifactSchema, computeInvocationSchema, computeResultSchema, type ComputeArtifact, type ComputeInvocation, type ComputeResult } from "./contracts";
import { loadComputeRuntimeLabConfig, type ComputeRuntimeLabConfig } from "./config";
import { computeArtifactIdentityHash } from "./artifact";

export class ComputeRuntimeDisabledError extends Error {
  constructor() {
    super("DYPAI Compute Runtime lab is disabled");
    this.name = "ComputeRuntimeDisabledError";
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

export function verifyArtifactIntegrity(artifact: ComputeArtifact): void {
  const expectedSource = Buffer.from(artifact.manifest.sourceHash, "hex");
  const actualSource = digest(artifact.source);
  if (expectedSource.length !== actualSource.length || !timingSafeEqual(expectedSource, actualSource)) {
    throw new Error("Compute artifact source hash mismatch");
  }
  const actualArtifact = Buffer.from(computeArtifactIdentityHash(artifact.manifest), "hex");
  const expectedArtifact = Buffer.from(artifact.manifest.artifactHash, "hex");
  if (expectedArtifact.length !== actualArtifact.length || !timingSafeEqual(expectedArtifact, actualArtifact)) {
    throw new Error("Compute artifact identity hash mismatch");
  }
}

export class ComputeRuntimeLabClient {
  constructor(
    private readonly config: ComputeRuntimeLabConfig = loadComputeRuntimeLabConfig(),
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private assertEnabled(): void {
    if (!this.config.enabled) throw new ComputeRuntimeDisabledError();
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      authorization: `Bearer ${this.config.controlToken}`,
    };
  }

  async deploy(artifactInput: ComputeArtifact): Promise<{ artifactHash: string; created: boolean }> {
    this.assertEnabled();
    const artifact = computeArtifactSchema.parse(artifactInput);
    verifyArtifactIntegrity(artifact);
    const response = await this.fetchImpl(
      `${this.config.baseUrl}/v1/artifacts/${artifact.manifest.artifactHash}`,
      {
        method: "PUT",
        headers: this.headers(),
        body: JSON.stringify(artifact),
        signal: AbortSignal.timeout(this.config.deployTimeoutMs),
      },
    );
    const body = await response.json().catch(() => null) as any;
    if (!response.ok) {
      const detail = typeof body?.error === "string" ? body.error
        : body?.error?.message || body?.error?.code || `HTTP ${response.status}`;
      throw new Error(`Compute artifact deploy failed: ${detail}`);
    }
    return {
      artifactHash: String(body?.artifactHash || artifact.manifest.artifactHash),
      created: Boolean(body?.created),
    };
  }

  async invoke(invocationInput: ComputeInvocation): Promise<ComputeResult> {
    this.assertEnabled();
    const invocation = computeInvocationSchema.parse(invocationInput);
    const response = await this.fetchImpl(`${this.config.baseUrl}/v1/invoke`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(invocation),
      signal: AbortSignal.timeout(Math.min(this.config.invokeTimeoutMs, invocation.limits.wallTimeMs + 5_000)),
    });
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== "object") {
      throw new Error(`Compute invocation returned an invalid response (HTTP ${response.status})`);
    }
    return computeResultSchema.parse(body);
  }
}
