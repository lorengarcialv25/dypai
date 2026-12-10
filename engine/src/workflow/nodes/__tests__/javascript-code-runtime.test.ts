import { describe, expect, it } from "bun:test";
import {
  getEffectiveJavaScriptCodeRuntime,
  getJavaScriptCodeRuntime,
  isJavaScriptCodeCfRuntime,
  requiresComputeArtifact,
} from "../javascript-code/runtime";

describe("javascript_code runtime selection", () => {
  it("defaults missing runtime to legacy VM", () => {
    expect(getJavaScriptCodeRuntime(undefined)).toBe("vm");
    expect(getJavaScriptCodeRuntime({})).toBe("vm");
    expect(isJavaScriptCodeCfRuntime({ code: `import x from "zod";` })).toBe(false);
  });

  it("uses explicit persisted runtime only", () => {
    expect(getJavaScriptCodeRuntime({ runtime: "cf" })).toBe("cf");
    expect(getJavaScriptCodeRuntime({ runtime: "cloudflare" })).toBe("cf");
    expect(getJavaScriptCodeRuntime({ runtime: "vm" })).toBe("vm");
    expect(getJavaScriptCodeRuntime({ runtime: "unexpected" })).toBe("vm");
  });

  it("accepts legacy alias fields defensively", () => {
    expect(getJavaScriptCodeRuntime({ execution_runtime: "edge" })).toBe("cf");
    expect(getJavaScriptCodeRuntime({ js_runtime: "legacy" })).toBe("vm");
  });
});

describe("getEffectiveJavaScriptCodeRuntime", () => {
  it("forces Cloudflare isolation in multi-tenant pool mode", () => {
    expect(getEffectiveJavaScriptCodeRuntime({ runtime: "vm" }, true)).toBe("cf");
    expect(getEffectiveJavaScriptCodeRuntime({}, true)).toBe("cf");
  });

  it("preserves the configured runtime in dedicated mode", () => {
    expect(getEffectiveJavaScriptCodeRuntime({ runtime: "vm" }, false)).toBe("vm");
    expect(getEffectiveJavaScriptCodeRuntime({ runtime: "cf" }, false)).toBe("cf");
  });
});

describe("requiresComputeArtifact", () => {
  it("fails closed for explicit Compute nodes", () => {
    expect(requiresComputeArtifact({ compute: { enabled: true }, code: "function main() {}" })).toBe(true);
    expect(requiresComputeArtifact({ compute: { enabled: false }, code: "function main() {}" })).toBe(false);
  });

  it("fails closed for exact npm imports that need publish-time bundling", () => {
    expect(requiresComputeArtifact({
      code: 'async function main() { return import("npm:javascript-lp-solver@1.0.3"); }',
    })).toBe(true);
    expect(requiresComputeArtifact({
      code: 'async function main() { return import("javascript-lp-solver"); }',
    })).toBe(false);
  });
});
