import { describe, expect, it } from "bun:test";
import { executeComputeJavaScript } from "../execution";
import { verifyComputeCapabilityToken } from "../capability-token";
import { computeInvocationSchema } from "../contracts";
import type { ComputeArtifact, ComputeInvocation, ComputeResult } from "../contracts";

const input = {
  projectId: "project-a",
  endpointId: "endpoint-a",
  nodeId: "node-a",
  code: "function main(data, { user }) { return { value: data.value + 1, user: user.id }; }",
  data: { value: 41 },
  input: { original: true },
  nodes: {},
  env: {},
  secrets: {},
  user: { id: "user-a", role: "authenticated", email: "user@example.com" },
  draft: true,
  timeoutMs: 7_500,
  invocationId: "invocation-a",
};

describe("compute JavaScript execution bridge", () => {
  // The stub clients below capture the envelope without validating it, which is
  // how a new field reached production unchecked: ComputeRuntimeLabClient.invoke
  // parses against a strict schema, so an envelope key the schema does not
  // declare fails every javascript_code node before it runs. Every envelope this
  // suite builds goes through the real schema here.
  it("builds an envelope the strict invocation schema accepts", async () => {
    let captured: ComputeInvocation | undefined;
    const client = {
      async deploy(value: ComputeArtifact) {
        return { artifactHash: value.manifest.artifactHash, created: true };
      },
      async invoke(value: ComputeInvocation) {
        captured = value;
        return { ok: true, output: null, logs: [], metrics: { wallTimeMs: 1, artifactCacheHit: false, responseBytes: 0 } } as ComputeResult;
      },
    };

    await executeComputeJavaScript(input, client);
    expect(captured).toBeDefined();
    expect(() => computeInvocationSchema.parse(captured)).not.toThrow();
  });

  it("tells the harness why a secret is absent, with names and no values", async () => {
    let captured: ComputeInvocation | undefined;
    const client = {
      async deploy(value: ComputeArtifact) {
        return { artifactHash: value.manifest.artifactHash, created: true };
      },
      async invoke(value: ComputeInvocation) {
        captured = value;
        return { ok: true, output: null, logs: [], metrics: { wallTimeMs: 1, artifactCacheHit: false, responseBytes: 0 } } as ComputeResult;
      },
    };

    await executeComputeJavaScript(
      { ...input, secrets: { TOKEN: "s3cr3t" }, referencedSecretNames: ["TOKEN"] },
      client,
    );
    expect(() => computeInvocationSchema.parse(captured)).not.toThrow();
    expect(captured!.secretsAccess).toEqual({ granted: false, referenced: ["TOKEN"] });
    expect(JSON.stringify(captured!.secretsAccess)).not.toContain("s3cr3t");
  });


  it("deploys a bound artifact and invokes the same identity", async () => {
    let artifact: ComputeArtifact | undefined;
    let invocation: ComputeInvocation | undefined;
    const expected: ComputeResult = {
      ok: true,
      output: { value: 42, user: "user-a" },
      logs: [],
      metrics: { wallTimeMs: 1, artifactCacheHit: true, responseBytes: 10 },
    };
    const client = {
      async deploy(value: ComputeArtifact) {
        artifact = value;
        return { artifactHash: value.manifest.artifactHash, created: true };
      },
      async invoke(value: ComputeInvocation) {
        invocation = value;
        return expected;
      },
    };

    const execution = await executeComputeJavaScript(input, client);
    expect(execution.result).toBe(expected);
    expect(execution.artifactCreated).toBe(true);
    expect(execution.limits).toMatchObject({ wallTimeMs: 7_500, cpuHardMs: 5_000, cpuSoftMs: 1_000 });
    expect(artifact?.manifest).toMatchObject({
      projectId: "project-a",
      endpointId: "endpoint-a",
      nodeId: "node-a",
      capabilities: [],
    });
    expect(invocation).toMatchObject({
      artifactHash: artifact?.manifest.artifactHash,
      identity: {
        invocationId: "invocation-a",
        projectId: "project-a",
        endpointId: "endpoint-a",
        nodeId: "node-a",
        userId: "user-a",
        draft: true,
      },
      data: { value: 41 },
      input: { original: true },
    });
  });

  it("clamps execution limits and omits malformed email identities", async () => {
    let invocation: ComputeInvocation | undefined;
    const client = {
      async deploy(value: ComputeArtifact) {
        return { artifactHash: value.manifest.artifactHash, created: false };
      },
      async invoke(value: ComputeInvocation): Promise<ComputeResult> {
        invocation = value;
        return {
          ok: true,
          output: null,
          logs: [],
          metrics: { wallTimeMs: 0, artifactCacheHit: true, responseBytes: 0 },
        };
      },
    };

    const execution = await executeComputeJavaScript({
      ...input,
      timeoutMs: 90_000,
      user: { ...input.user, email: "not-an-email" },
    }, client);
    expect(execution.limits.wallTimeMs).toBe(30_000);
    expect(invocation?.identity.userEmail).toBeUndefined();
  });

  it("invokes a precompiled reference without redeploying source", async () => {
    let deployCalls = 0;
    let invocation: ComputeInvocation | undefined;
    const artifactHash = "a".repeat(64);
    const sourceHash = "b".repeat(64);
    const client = {
      async deploy(value: ComputeArtifact) {
        deployCalls += 1;
        return { artifactHash: value.manifest.artifactHash, created: true };
      },
      async invoke(value: ComputeInvocation): Promise<ComputeResult> {
        invocation = value;
        return { ok: true, output: 42, logs: [], metrics: { wallTimeMs: 1, artifactCacheHit: true, responseBytes: 2 } };
      },
    };

    const execution = await executeComputeJavaScript({
      ...input,
      artifactReference: {
        artifactHash,
        sourceHash,
        runtime: "deno-v1",
        capabilities: [],
        limits: {
          memoryMb: 128,
          wallTimeMs: 2_000,
          cpuSoftMs: 100,
          cpuHardMs: 250,
          responseBytes: 1_048_576,
          logEntries: 50,
        },
      },
    }, client);
    expect(deployCalls).toBe(0);
    expect(execution).toMatchObject({ artifactHash, artifactCreated: false, limits: { wallTimeMs: 2_000 } });
    expect(invocation?.artifactHash).toBe(artifactHash);
  });

  it("signs an identity-bound RPC grant and withholds undeclared secrets", async () => {
    let invocation: ComputeInvocation | undefined;
    const signingSecret = "compute-test-secret-0123456789abcdef0123456789abcdef";
    const client = {
      async deploy(value: ComputeArtifact) {
        return { artifactHash: value.manifest.artifactHash, created: false };
      },
      async invoke(value: ComputeInvocation): Promise<ComputeResult> {
        invocation = value;
        return { ok: true, output: null, logs: [], metrics: { wallTimeMs: 1, artifactCacheHit: true, responseBytes: 2 } };
      },
    };

    await executeComputeJavaScript({
      ...input,
      secrets: { API_KEY: "must-not-cross" },
      artifactReference: {
        artifactHash: "c".repeat(64),
        sourceHash: "d".repeat(64),
        runtime: "deno-v1",
        capabilities: ["db.project"],
        httpAllowedHosts: [],
        limits: { memoryMb: 128, wallTimeMs: 2_000, cpuSoftMs: 100, cpuHardMs: 250, responseBytes: 1_048_576, logEntries: 50 },
      },
      rpc: {
        url: "http://engine.internal/internal/compute/rpc",
        signingSecret,
        budgets: { db: 4, http: 0, storage: 0, dypai: 0 },
        requestId: "request-root-a",
      },
    }, client);

    expect(invocation?.secrets).toEqual({});
    expect(invocation?.rpc?.url).toBe("http://engine.internal/internal/compute/rpc");
    expect(invocation?.rpc?.budgets).toEqual({ db: 4, http: 0, storage: 0, dypai: 0 });
    const claims = verifyComputeCapabilityToken(signingSecret, invocation!.rpc!.token, {
      projectId: "project-a",
      endpointId: "endpoint-a",
      nodeId: "node-a",
      invocationId: "invocation-a",
    });
    expect(claims.capabilities).toEqual(["db.project"]);
    expect(claims.requestId).toBe("request-root-a");
    expect(claims.httpAllowedHosts).toEqual([]);
    expect(claims.budgets.db).toBe(4);
  });

  it("injects only statically referenced secrets when secrets.read is granted", async () => {
    let invocation: ComputeInvocation | undefined;
    const client = {
      async deploy(value: ComputeArtifact) {
        return { artifactHash: value.manifest.artifactHash, created: false };
      },
      async invoke(value: ComputeInvocation): Promise<ComputeResult> {
        invocation = value;
        return { ok: true, output: null, logs: [], metrics: { wallTimeMs: 1, artifactCacheHit: true, responseBytes: 2 } };
      },
    };

    await executeComputeJavaScript({
      ...input,
      secrets: { API_KEY: "allowed", OTHER_SECRET: "must-not-cross" },
      referencedSecretNames: ["API_KEY"],
      artifactReference: {
        artifactHash: "1".repeat(64),
        sourceHash: "2".repeat(64),
        runtime: "deno-v1",
        capabilities: ["secrets.read"],
        httpAllowedHosts: [],
        limits: { memoryMb: 128, wallTimeMs: 2_000, cpuSoftMs: 100, cpuHardMs: 250, responseBytes: 1_048_576, logEntries: 50 },
      },
    }, client);

    expect(invocation?.secrets).toEqual({ API_KEY: "allowed" });
    expect(invocation?.rpc).toBeUndefined();
  });

  it("fails before invocation when helper capabilities have no RPC configuration", async () => {
    const client = {
      async deploy(value: ComputeArtifact) { return { artifactHash: value.manifest.artifactHash, created: false }; },
      async invoke(_value: ComputeInvocation): Promise<ComputeResult> {
        throw new Error("must not invoke");
      },
    };
    await expect(executeComputeJavaScript({
      ...input,
      artifactReference: {
        artifactHash: "e".repeat(64), sourceHash: "f".repeat(64), runtime: "deno-v1",
        capabilities: ["http.allowlist"],
        limits: { memoryMb: 128, wallTimeMs: 2_000, cpuSoftMs: 100, cpuHardMs: 250, responseBytes: 1_048_576, logEntries: 50 },
      },
    }, client)).rejects.toThrow(/no RPC grant/);
  });
});
