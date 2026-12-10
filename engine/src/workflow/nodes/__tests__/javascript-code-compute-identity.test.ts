/**
 * Regression: webhook triggers used to set currentUser.endpoint_name =
 * "webhooks/<name>", while Compute artifacts register manifest.endpointId as
 * the bare system.endpoints.name. matchingIdentity then returned 403
 * ARTIFACT_IDENTITY_MISMATCH for every delivery.
 *
 * javascript-code must use artifact_endpoint_id exclusively when a published
 * compute_artifact is present, and fail closed locally if it is missing.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import * as realConfig from "../../../core/config";

const realGetSettings = realConfig.getSettings;

// Los mocks de módulo son globales al proceso. Estos tres sustituyen módulos
// core por una superficie parcial, así que sin reponerlos los ficheros que
// corran después se encuentran `currentProjectId`, `currentJwtSecret`… como
// `undefined`. Copia antes de pisarlos; se reponen en el afterAll de abajo.
const realDb = { ...(await import("../../../core/db")) };
const realCurrentProject = { ...(await import("../../../core/current-project")) };
const realProjectConfig = { ...(await import("../../../core/project-config")) };

// Typed parameter so `mock.calls[0][0]` is inspectable without an unsafe cast.
const executeComputeJavaScript = mock(async (_input: {
  endpointId: string;
  rpc?: { requestId?: string | null };
}) => ({
  result: { ok: true, output: { ok: true }, logs: [] },
}));

mock.module("../../../core/compute-runtime/config", () => ({
  loadComputeRuntimeLabConfig: () => ({
    enabled: true,
    jitEnabled: false,
    rpcUrl: "http://engine.internal/internal/compute/rpc",
  }),
}));

mock.module("../../../core/compute-runtime/execution", () => ({
  executeComputeJavaScript,
}));

mock.module("../../../core/compute-runtime/local-build-reference", () => ({
  loadLocalComputeArtifactReference: async () => null,
}));

mock.module("../../../core/config", () => ({
  ...realConfig,
  getSettings: () => ({
    ...realGetSettings(),
    PROJECT_ID: "proj-1",
    JS_CODE_MAX_TIMEOUT_MS: 5000,
    JS_CODE_MAX_DB_CALLS: 50,
    JS_CODE_MAX_HTTP_CALLS: 10,
    JS_CODE_MAX_STORAGE_CALLS: 20,
    JS_CODE_MAX_DYPAI_CALLS: 5,
    CF_FUNCTIONS_ENABLED: false,
  }),
}));

afterAll(() => {
  mock.module("../../../core/config", () => ({ ...realConfig }));
  mock.module("../../../core/db", () => realDb);
  mock.module("../../../core/current-project", () => realCurrentProject);
  mock.module("../../../core/project-config", () => realProjectConfig);
});

mock.module("../../../core/db", () => ({
  requestConfigStorage: { getStore: () => null },
  requestProjectIdStorage: { getStore: () => "proj-1" },
}));

mock.module("../../../core/current-project", () => ({
  isDraftMode: () => false,
}));

mock.module("../../../core/project-config", () => ({
  isPoolMode: () => false,
}));

const ARTIFACT = {
  artifactHash: "a".repeat(64),
  sourceHash: "b".repeat(64),
  runtime: "deno-v1",
  capabilities: [],
  httpAllowedHosts: [],
  limits: {
    memoryMb: 128,
    wallTimeMs: 5000,
    cpuSoftMs: 100,
    cpuHardMs: 250,
    responseBytes: 1024 * 1024,
    logEntries: 50,
  },
};

describe("JavaScript Code — Compute identity", () => {
  beforeEach(() => {
    executeComputeJavaScript.mockClear();
  });

  it("invokes Compute with artifact_endpoint_id, not a webhooks/ route prefix", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code/index");
    const { mockContext } = await import("./helpers");

    const ctx = mockContext({
      code: "function main(data) { return data; }",
      compute_artifact: ARTIFACT,
    });
    (ctx.context as any).currentUser = {
      id: "webhook",
      role: "public",
      // Telemetry may still mention the route in other fields; ownership must not.
      endpoint_name: "stripe-payments",
      artifact_endpoint_id: "stripe-payments",
      workflow_id: "00000000-0000-0000-0000-000000000099",
    };

    await JavaScriptCodeNode.run(ctx as any);

    expect(executeComputeJavaScript).toHaveBeenCalledTimes(1);
    const arg = executeComputeJavaScript.mock.calls[0]![0] as { endpointId: string };
    expect(arg.endpointId).toBe("stripe-payments");
    expect(arg.endpointId).not.toContain("webhooks/");
  });

  it("fails closed with an explicit local error when artifact_endpoint_id is missing", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code/index");
    const { mockContext } = await import("./helpers");
    const { CodeSandboxError } = await import("../../../core/sandbox");

    const ctx = mockContext({
      code: "function main(data) { return data; }",
      compute_artifact: ARTIFACT,
    });
    // The historical bug shape: prefixed route label, no canonical ownership id.
    (ctx.context as any).currentUser = {
      id: "webhook",
      role: "public",
      endpoint_name: "webhooks/stripe-payments",
      workflow_id: "00000000-0000-0000-0000-000000000099",
    };

    let err: unknown;
    try {
      await JavaScriptCodeNode.run(ctx as any);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CodeSandboxError);
    expect(String((err as Error).message)).toMatch(/ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE/);
    expect(executeComputeJavaScript).not.toHaveBeenCalled();
  });

  it("never sends a webhooks/ prefix even if somehow present only on endpoint_name", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code/index");
    const { mockContext } = await import("./helpers");

    const ctx = mockContext({
      code: "function main(data) { return data; }",
      compute_artifact: ARTIFACT,
    });
    (ctx.context as any).currentUser = {
      endpoint_name: "webhooks/stripe-payments",
      artifact_endpoint_id: "stripe-payments",
    };

    await JavaScriptCodeNode.run(ctx as any);
    const arg = executeComputeJavaScript.mock.calls[0]![0] as { endpointId: string };
    expect(arg.endpointId).toBe("stripe-payments");
  });

  it("passes root request correlation into the signed Compute RPC grant", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code/index");
    const { mockContext } = await import("./helpers");

    const ctx = mockContext({
      code: "function main(data) { return data; }",
      compute_artifact: { ...ARTIFACT, capabilities: ["dypai.run"] },
    });
    (ctx.context as any).currentUser = {
      artifact_endpoint_id: "capacity-probe-chain",
      request_id: "request-root-a",
      execution_id: "execution-root-a",
    };

    await JavaScriptCodeNode.run(ctx as any);

    const arg = executeComputeJavaScript.mock.calls.at(-1)![0];
    expect(arg.rpc?.requestId).toBe("request-root-a");
  });
});

describe("JavaScript Code — legacy identity fallback", () => {
  it("accepts a bare endpoint_name when artifact_endpoint_id is absent (stale cron payload)", async () => {
    // BullMQ repeatable jobs freeze their payload; pool mode never re-syncs at
    // boot. A cron registered before artifact_endpoint_id existed replays an
    // identity without it, and its endpoint_name IS the canonical name.
    const { JavaScriptCodeNode } = await import("../javascript-code/index");
    const { mockContext } = await import("./helpers");

    const ctx = mockContext({
      code: "function main(data) { return data; }",
      compute_artifact: ARTIFACT,
    });
    (ctx.context as any).currentUser = {
      id: "service",
      endpoint_name: "sync-google-reviews",
    };

    executeComputeJavaScript.mockClear();
    await JavaScriptCodeNode.run(ctx as any);

    const arg = executeComputeJavaScript.mock.calls.at(-1)![0];
    expect(arg.endpointId).toBe("sync-google-reviews");
  });

  it("still refuses a synthetic route label as ownership", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code/index");
    const { mockContext } = await import("./helpers");

    for (const label of ["webhooks/stripe-payments", "schedule:87f3390c"]) {
      const ctx = mockContext({
        code: "function main(data) { return data; }",
        compute_artifact: ARTIFACT,
      });
      (ctx.context as any).currentUser = { id: "service", endpoint_name: label };

      await expect(JavaScriptCodeNode.run(ctx as any)).rejects.toThrow(
        /ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE/,
      );
    }
  });
});
