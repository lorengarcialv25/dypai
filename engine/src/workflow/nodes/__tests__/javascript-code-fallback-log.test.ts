/**
 * Every Cloudflare invocation is a node the Compute migration has not captured.
 * Production shows ~300/day of them while Compute serves ~18k/day, and the gate
 * that lets them through is not visible from the outside: the artifact lives in
 * `workflow_code` but never reaches `ctx.input.compute_artifact` for some of
 * them. `js_runtime_fallback_to_cf` is what makes that decision greppable.
 *
 * The assertions below are about the shape of that record, because a diagnostic
 * that silently loses a field is worse than no diagnostic at all.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import * as realConfig from "../../../core/config";

const realGetSettings = realConfig.getSettings;

// Module mocks are process-global. Copy before overwriting; restored in afterAll.
const realDb = { ...(await import("../../../core/db")) };
const realCurrentProject = { ...(await import("../../../core/current-project")) };
const realProjectConfig = { ...(await import("../../../core/project-config")) };
const realLogger = { ...(await import("../../../core/logger")) };

const infoCalls: string[][] = [];

mock.module("../../../core/logger", () => ({
  ...realLogger,
  logger: {
    debug: () => {},
    info: (...args: string[]) => { infoCalls.push(args); },
    warn: () => {},
    error: () => {},
  },
}));

mock.module("../../../core/compute-runtime/config", () => ({
  loadComputeRuntimeLabConfig: () => ({ enabled: true, jitEnabled: false, rpcUrl: "" }),
}));

mock.module("../../../core/compute-runtime/local-build-reference", () => ({
  loadLocalComputeArtifactReference: async () => null,
}));

mock.module("../../../core/db", () => ({
  requestConfigStorage: { getStore: () => null },
  requestProjectIdStorage: { getStore: () => "proj-1" },
}));

mock.module("../../../core/current-project", () => ({ isDraftMode: () => false }));
mock.module("../../../core/project-config", () => ({ isPoolMode: () => false }));

mock.module("../../../core/config", () => ({
  ...realConfig,
  getSettings: () => ({
    ...realGetSettings(),
    PROJECT_ID: "proj-1",
    JS_CODE_MAX_TIMEOUT_MS: 5000,
    // Off on purpose: the node throws right after the record is emitted, so the
    // test never needs a live dispatcher to observe the Cloudflare branch.
    CF_FUNCTIONS_ENABLED: false,
  }),
}));

afterAll(() => {
  mock.module("../../../core/config", () => ({ ...realConfig }));
  mock.module("../../../core/db", () => realDb);
  mock.module("../../../core/current-project", () => realCurrentProject);
  mock.module("../../../core/project-config", () => realProjectConfig);
  mock.module("../../../core/logger", () => realLogger);
});

async function runNodeExpectingCfBranch(params: Record<string, unknown>) {
  const { JavaScriptCodeNode } = await import("../javascript-code/index");
  const { mockContext } = await import("./helpers");
  const ctx = mockContext({ code: "function main(data) { return data; }", ...params });
  (ctx.context as any).currentUser = {
    id: "u1",
    role: "public",
    endpoint_name: "amazon-inbound-shipments",
    workflow_id: "00000000-0000-0000-0000-000000000001",
  };
  (ctx as any).step = { id: "sec" };
  // The Cloudflare branch is disabled in settings, so it throws right after the
  // diagnostic is written. That throw is the signal we reached the branch.
  await JavaScriptCodeNode.run(ctx as any).catch(() => {});
  const record = infoCalls.find((c) => c[0] === "js_runtime_fallback_to_cf");
  return record ? JSON.parse(record[1]!) : null;
}

describe("js_runtime_fallback_to_cf", () => {
  beforeEach(() => { infoCalls.length = 0; });

  it("records why a node without an artifact fell through to Cloudflare", async () => {
    const record = await runNodeExpectingCfBranch({ runtime: "cf" });

    expect(record).not.toBeNull();
    expect(record.compute_enabled).toBe(true);
    expect(record.artifact_resolved).toBe("none");
    expect(record.artifact_param).toBe("undefined");
    expect(record.jit_enabled).toBe(false);
    expect(record.draft).toBe(false);
    expect(record.node_id).toBe("sec");
    expect(record.endpoint).toBe("amazon-inbound-shipments");
    expect(record.project_id).toBe("proj-1");
  });

  it("carries no user code, secrets or artifact contents", async () => {
    const record = await runNodeExpectingCfBranch({ runtime: "cf" });

    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("function main");
    expect(Object.keys(record)).not.toContain("code");
    expect(Object.keys(record)).not.toContain("compute_artifact");
  });
});
