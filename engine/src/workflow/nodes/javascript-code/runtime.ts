export type JavaScriptCodeRuntime = "vm" | "cf";

const CF_VALUES = new Set(["cf", "cloudflare", "edge"]);
const VM_VALUES = new Set(["vm", "sandbox", "legacy"]);

function normalizeRuntimeValue(value: unknown): JavaScriptCodeRuntime | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (CF_VALUES.has(normalized)) return "cf";
  if (VM_VALUES.has(normalized)) return "vm";
  return null;
}

/**
 * Runtime selection is a persisted compile-time decision.
 *
 * Missing/unknown values intentionally default to the legacy VM path so existing
 * workflow_code rows never get reclassified by newer detector logic.
 */
export function getJavaScriptCodeRuntime(params: Record<string, unknown> | undefined | null): JavaScriptCodeRuntime {
  if (!params || typeof params !== "object") return "vm";
  return (
    normalizeRuntimeValue(params.runtime)
    ?? normalizeRuntimeValue(params.execution_runtime)
    ?? normalizeRuntimeValue(params.js_runtime)
    ?? "vm"
  );
}

/**
 * Pool mode is a multi-tenant trust boundary. User JavaScript must execute in
 * the per-project Cloudflare isolate, never inside the shared engine process.
 * Dedicated engines keep the persisted runtime for backwards compatibility.
 */
export function getEffectiveJavaScriptCodeRuntime(
  params: Record<string, unknown> | undefined | null,
  poolMode: boolean,
): JavaScriptCodeRuntime {
  return poolMode ? "cf" : getJavaScriptCodeRuntime(params);
}

export function isJavaScriptCodeCfRuntime(params: Record<string, unknown> | undefined | null): boolean {
  return getJavaScriptCodeRuntime(params) === "cf";
}

/**
 * Nodes that explicitly opt into Compute, or that carry pinned npm imports
 * which only the publish-time Compute bundler can materialize, must never
 * silently fall through to a legacy runtime.
 */
export function requiresComputeArtifact(
  params: Record<string, unknown> | undefined | null,
): boolean {
  if (!params || typeof params !== "object") return false;
  const compute = params.compute;
  if (
    compute
    && typeof compute === "object"
    && !Array.isArray(compute)
    && (compute as Record<string, unknown>).enabled === true
  ) {
    return true;
  }
  const code = typeof params.code === "string" ? params.code : "";
  return /\bimport\s*(?:\(|[^;\n]*?\bfrom\s*)\s*["']npm:[^"']+["']/u.test(code);
}
