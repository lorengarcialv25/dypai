import { createCompilerYield } from "./compilerYield";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { BackendDiagnostic } from "./types";
import type { EndpointPushPayload } from "./effectiveWorkflows";
import {
  attachComputeArtifactReferences,
  auditComputeCapabilities,
  buildComputeArtifact,
  computeArtifactObjectKey,
  computeHttpAllowedHostSchema,
  computeLimitsSchema,
  encodeComputeArtifactBundle,
  normalizeComputeLimits,
  type ComputeArtifact,
  type ComputeArtifactManifest,
  type ComputeLimits,
} from "./compute-runtime";
import {
  analyzeComputeNpmImports,
  bundleComputePayloadDependencies,
  ComputeDependencyBundleError,
} from "./computeDependencyBundle";

export const COMPUTE_ARTIFACT_COMPILER_VERSION = "compute-publish-v2";

export type PrepareComputePushPayloadsOptions = {
  projectId: string;
  capabilityGrants?: Record<string, unknown>;
  /** Internal only: original sources used for capability auditing after npm bundling. */
  auditCodeByNode?: ReadonlyMap<string, string>;
};

export type PreparedComputeArtifact = {
  projectId: string;
  endpointName: string;
  nodeId: string;
  artifactHash: string;
  sourceHash: string;
  bundleHash: string;
  bundleFormat: "source-v1";
  objectKey: string;
  sourceBytes: number;
  bundleBytes: number;
  compilerVersion: string;
  manifest: ComputeArtifactManifest;
  bundleBase64: string;
};

export type PrepareComputePushPayloadsResult = {
  ok: boolean;
  payloads: EndpointPushPayload[];
  artifacts: PreparedComputeArtifact[];
  diagnostics: BackendDiagnostic[];
  skippedNodes: number;
  nodePlan: Array<{
    endpointName: string;
    nodeId: string;
    status: "artifact" | "legacy";
    capabilities: ComputeArtifactManifest["capabilities"];
    httpAllowedHosts: string[];
    reason?: string;
  }>;
};

const CAPABILITIES = new Set<ComputeArtifactManifest["capabilities"][number]>([
  "db.user",
  "db.project",
  "storage.user",
  "storage.project",
  "http.allowlist",
  "dypai.invoke",
  "secrets.read",
]);

const ACCEPTED_BY_HELPER = Object.freeze({
  db: new Set(["db.user", "db.project"]),
  storage: new Set(["storage.user", "storage.project"]),
  http: new Set(["http.allowlist"]),
  dypai: new Set(["dypai.invoke"]),
  secrets: new Set(["secrets.read"]),
});

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function contentHash(payload: EndpointPushPayload): string {
  return createHash("sha256").update(stableJson({
    workflow: payload.workflow,
    workflow_code: payload.workflow_code,
    input: payload.input,
    output: payload.output,
  })).digest("hex").slice(0, 16);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function declaredCompute(parameters: Record<string, unknown>, policyGrant?: unknown): {
  explicitlyEnabled: boolean;
  disabled: boolean;
  capabilities: ComputeArtifactManifest["capabilities"];
  httpAllowedHosts: string[];
  limits?: Partial<ComputeLimits>;
  error?: string;
} {
  const compute = asRecord(parameters.compute);
  const policyObject = asRecord(policyGrant);
  const policyCapabilities = Array.isArray(policyGrant)
    ? policyGrant
    : policyObject.capabilities;
  const policyHosts = Array.isArray(policyGrant)
    ? undefined
    : policyObject.httpAllowedHosts;
  const nodeGrant = compute.capabilities ?? parameters.compute_capabilities;
  const nodeHosts = compute.httpAllowedHosts ?? parameters.compute_http_allowed_hosts;
  const explicitlyEnabled = compute.enabled === true || policyGrant !== undefined;
  const disabled = compute.enabled === false;
  if (disabled && policyGrant !== undefined) {
    return { explicitlyEnabled: true, disabled, capabilities: [], httpAllowedHosts: [], error: "policy grant conflicts with compute.enabled=false" };
  }
  if (nodeGrant !== undefined && policyCapabilities !== undefined && stableJson(nodeGrant) !== stableJson(policyCapabilities)) {
    return { explicitlyEnabled: true, disabled, capabilities: [], httpAllowedHosts: [], error: "node and dypai/compute.json capabilities differ" };
  }
  if (nodeHosts !== undefined && policyHosts !== undefined && stableJson(nodeHosts) !== stableJson(policyHosts)) {
    return { explicitlyEnabled: true, disabled, capabilities: [], httpAllowedHosts: [], error: "node and dypai/compute.json HTTP hosts differ" };
  }
  const raw = policyCapabilities ?? nodeGrant ?? [];
  if (!Array.isArray(raw)) {
    return { explicitlyEnabled, disabled, capabilities: [], httpAllowedHosts: [], error: "compute capabilities must be an array" };
  }
  const values: string[] = raw.map(String);
  const invalid = values.filter((value) => !CAPABILITIES.has(value as ComputeArtifactManifest["capabilities"][number]));
  if (invalid.length) {
    return { explicitlyEnabled, disabled, capabilities: [], httpAllowedHosts: [], error: `unsupported compute capabilities: ${invalid.join(", ")}` };
  }
  const rawHosts = policyHosts ?? nodeHosts ?? [];
  if (!Array.isArray(rawHosts)) {
    return { explicitlyEnabled, disabled, capabilities: [], httpAllowedHosts: [], error: "compute httpAllowedHosts must be an array" };
  }
  let httpAllowedHosts: string[];
  try {
    httpAllowedHosts = [...new Set(rawHosts.map((host) => computeHttpAllowedHostSchema.parse(host)))].sort();
  } catch (error) {
    return { explicitlyEnabled, disabled, capabilities: [], httpAllowedHosts: [], error: `invalid HTTP allowlist host: ${String((error as Error).message).slice(0, 160)}` };
  }
  const hasHttp = values.includes("http.allowlist");
  if (hasHttp !== (httpAllowedHosts.length > 0)) {
    return {
      explicitlyEnabled,
      disabled,
      capabilities: [],
      httpAllowedHosts: [],
      error: hasHttp
        ? "http.allowlist requires at least one exact httpAllowedHosts entry"
        : "httpAllowedHosts requires the http.allowlist capability",
    };
  }
  const rawLimits = compute.limits;
  let limits: Partial<ComputeLimits> | undefined;
  if (rawLimits !== undefined) {
    const candidate = asRecord(rawLimits);
    const allowed = new Set(["memoryMb", "cpuSoftMs", "cpuHardMs", "responseBytes", "logEntries"]);
    const unknown = Object.keys(candidate).filter((key) => !allowed.has(key));
    if (unknown.length) {
      return {
        explicitlyEnabled,
        disabled,
        capabilities: [],
        httpAllowedHosts: [],
        error: `unsupported Compute limit fields: ${unknown.join(", ")}`,
      };
    }
    try {
      // timeout_ms owns wallTimeMs. Normalizing a complete vector validates
      // all hard caps plus cpuSoftMs <= cpuHardMs.
      const normalized = normalizeComputeLimits(candidate as Partial<ComputeLimits>);
      limits = Object.fromEntries(
        Object.keys(candidate).map((key) => [key, normalized[key as keyof ComputeLimits]]),
      ) as Partial<ComputeLimits>;
      computeLimitsSchema.parse({ ...normalizeComputeLimits(), ...limits });
    } catch (error) {
      return {
        explicitlyEnabled,
        disabled,
        capabilities: [],
        httpAllowedHosts: [],
        error: `invalid Compute limits: ${String((error as Error).message).slice(0, 240)}`,
      };
    }
  }
  return {
    explicitlyEnabled,
    disabled,
    capabilities: [...new Set(values)].sort() as ComputeArtifactManifest["capabilities"],
    httpAllowedHosts,
    limits,
  };
}

function incompatibleRuntimeReason(code: string): string | null {
  try {
    if (analyzeComputeNpmImports(code).length) return "module import requires publish-time bundling";
  } catch (error) {
    return String((error as Error).message);
  }
  if (/\b(?:Deno|Bun|process)\s*\./.test(code)) return "host runtime API";
  if (/\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\s*\(/.test(code)) return "direct network API; use ctx.http with an exact policy v2 domain allowlist";
  return null;
}

function diagnostic(
  payload: EndpointPushPayload,
  nodeId: string,
  message: string,
  explicit: boolean,
): BackendDiagnostic {
  return {
    severity: explicit ? "error" : "warn",
    rule: "compute_artifact_not_prepared",
    endpoint: payload.name,
    file: payload.workflow_source.file,
    loc: nodeId,
    message: `Compute skipped for javascript_code '${nodeId}': ${message}. The node was not materialized.`,
    fix_hint: explicit
      ? "Fix the Compute declaration/code before publishing; explicit legacy execution is allowed only where a verified legacy runtime exists."
      : "Declare parameters.compute.capabilities explicitly after reviewing the required helper scopes.",
  };
}

function prepareNode(
  projectId: string,
  payload: EndpointPushPayload,
  node: Record<string, unknown>,
  policyGrant?: unknown,
  auditCode?: string,
): { artifact?: ComputeArtifact; diagnostic?: BackendDiagnostic; skipped: boolean } {
  const nodeId = typeof node.id === "string" ? node.id.trim() : "";
  const parameters = asRecord(node.parameters);
  const code = parameters.code;
  const declaration = declaredCompute(parameters, policyGrant);
  if (!nodeId) return { skipped: true, diagnostic: diagnostic(payload, "<missing>", "node id is missing", declaration.explicitlyEnabled) };
  if (declaration.error) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, declaration.error, declaration.explicitlyEnabled) };
  }
  if (declaration.disabled) return { skipped: true };
  if (typeof code !== "string" || !code.trim()) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, "source code is missing", declaration.explicitlyEnabled) };
  }
  const runtimeReason = incompatibleRuntimeReason(code);
  if (runtimeReason) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, runtimeReason, declaration.explicitlyEnabled) };
  }
  if (declaration.capabilities.includes("db.user")) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, "db.user is fail-closed until row-scoped operations exist", declaration.explicitlyEnabled) };
  }
  let audit;
  try {
    audit = auditComputeCapabilities(auditCode || code, declaration.capabilities);
  } catch (error) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, `JavaScript parse failed: ${String((error as Error).message).slice(0, 200)}`, declaration.explicitlyEnabled) };
  }
  if (audit.dynamicSecretAccess) {
    return {
      skipped: true,
      diagnostic: diagnostic(
        payload,
        nodeId,
        "dynamic secret access is not supported; reference explicit keys such as ctx.secrets.API_TOKEN",
        declaration.explicitlyEnabled,
      ),
    };
  }
  if (audit.missing.length) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, `missing explicit scope for ${audit.missing.join(", ")}`, declaration.explicitlyEnabled) };
  }
  const undeclaredHosts = audit.httpLiteralHosts.filter(
    (host) => !declaration.httpAllowedHosts.includes(host),
  );
  if (undeclaredHosts.length) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, `HTTP hosts missing from allowlist: ${undeclaredHosts.join(", ")}`, declaration.explicitlyEnabled) };
  }
  if (!audit.dynamicHttpCalls) {
    const excessiveHosts = declaration.httpAllowedHosts.filter(
      (host) => !audit.httpLiteralHosts.includes(host),
    );
    if (excessiveHosts.length) {
      return { skipped: true, diagnostic: diagnostic(payload, nodeId, `unused/excessive HTTP hosts: ${excessiveHosts.join(", ")}`, declaration.explicitlyEnabled) };
    }
  }
  const usedCapabilities = new Set<string>();
  for (const helper of audit.helpers) {
    for (const capability of declaration.capabilities) {
      if (ACCEPTED_BY_HELPER[helper].has(capability)) usedCapabilities.add(capability);
    }
  }
  const excessive = declaration.capabilities.filter((capability) => !usedCapabilities.has(capability));
  if (excessive.length) {
    return { skipped: true, diagnostic: diagnostic(payload, nodeId, `unused/excessive capabilities: ${excessive.join(", ")}`, declaration.explicitlyEnabled) };
  }
  const timeoutRaw = parameters.timeout_ms;
  const wallTimeMs = typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw)
    ? Math.max(100, Math.min(30_000, Math.trunc(timeoutRaw)))
    : 5_000;
  try {
    return {
      skipped: false,
      artifact: buildComputeArtifact({
        projectId,
        endpointId: payload.name,
        nodeId,
        userCode: code,
        capabilities: declaration.capabilities,
        httpAllowedHosts: declaration.httpAllowedHosts,
        limits: { ...declaration.limits, wallTimeMs },
      }),
    };
  } catch (error) {
    return {
      skipped: true,
      diagnostic: diagnostic(
        payload,
        nodeId,
        `invalid Compute artifact settings: ${String((error as Error).message).slice(0, 240)}`,
        declaration.explicitlyEnabled,
      ),
    };
  }
}

import { jsTimeoutDiagnostics } from "./jsTimeoutDiagnostics";

function* prepareComputePushPayloadSteps(
  payloads: EndpointPushPayload[],
  options: PrepareComputePushPayloadsOptions,
): Generator<void, PrepareComputePushPayloadsResult> {
  if (!options.projectId.trim()) throw new Error("Compute preparation requires projectId");
  const artifacts: PreparedComputeArtifact[] = [];
  const diagnostics: BackendDiagnostic[] = [];
  const nodePlan: PrepareComputePushPayloadsResult["nodePlan"] = [];
  const grants = options.capabilityGrants || {};
  const usedGrantKeys = new Set<string>();
  let skippedNodes = 0;
  const preparedPayloads: EndpointPushPayload[] = [];
  for (const payload of payloads) {
    const nodes = Array.isArray(payload.workflow_code.nodes) ? payload.workflow_code.nodes : [];
    const endpointArtifacts: ComputeArtifact[] = [];
    const nodeIds = new Set<string>();
    for (const rawNode of nodes) {
      yield;
      if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) continue;
      const node = rawNode as Record<string, unknown>;
      if (node.node_type !== "javascript_code") continue;
      const nodeId = typeof node.id === "string" ? node.id : "";
      const timeoutDiagnostics = jsTimeoutDiagnostics(asRecord(node.parameters).timeout_ms, `workflow.nodes[${nodeId}].timeout_ms`);
      diagnostics.push(...timeoutDiagnostics.map(d => ({ ...d, endpoint: payload.name, file: payload.name })));
      if (timeoutDiagnostics.some(d => d.severity === "error")) { skippedNodes += 1; continue; }
      if (nodeIds.has(nodeId)) {
        diagnostics.push(diagnostic(payload, nodeId || "<missing>", "duplicate node id", true));
        skippedNodes += 1;
        continue;
      }
      nodeIds.add(nodeId);
      const grantKey = `${payload.name}/${nodeId}`;
      const policyGrant = Object.prototype.hasOwnProperty.call(grants, grantKey)
        ? grants[grantKey]
        : undefined;
      if (policyGrant !== undefined) usedGrantKeys.add(grantKey);
      const prepared = prepareNode(
        options.projectId,
        payload,
        node,
        policyGrant,
        options.auditCodeByNode?.get(grantKey),
      );
      if (prepared.diagnostic) diagnostics.push(prepared.diagnostic);
      if (prepared.skipped) skippedNodes += 1;
      if (!prepared.artifact) {
        const declaration = declaredCompute(asRecord(node.parameters), policyGrant);
        nodePlan.push({
          endpointName: payload.name,
          nodeId: nodeId || "<missing>",
          status: "legacy",
          capabilities: declaration.capabilities,
          httpAllowedHosts: declaration.httpAllowedHosts,
          reason: prepared.diagnostic?.message || (declaration.disabled ? "compute.enabled=false" : "not prepared"),
        });
        continue;
      }
      nodePlan.push({
        endpointName: payload.name,
        nodeId: prepared.artifact.manifest.nodeId,
        status: "artifact",
        capabilities: prepared.artifact.manifest.capabilities,
        httpAllowedHosts: prepared.artifact.manifest.httpAllowedHosts || [],
      });
      endpointArtifacts.push(prepared.artifact);
      const bundle = encodeComputeArtifactBundle(prepared.artifact);
      artifacts.push({
        projectId: options.projectId,
        endpointName: payload.name,
        nodeId: prepared.artifact.manifest.nodeId,
        artifactHash: prepared.artifact.manifest.artifactHash,
        sourceHash: prepared.artifact.manifest.sourceHash,
        bundleHash: bundle.bundleHash,
        bundleFormat: bundle.format,
        objectKey: computeArtifactObjectKey(bundle.artifactHash),
        sourceBytes: prepared.artifact.manifest.sourceBytes,
        bundleBytes: bundle.bytes.byteLength,
        compilerVersion: COMPUTE_ARTIFACT_COMPILER_VERSION,
        // The returned metadata must describe the exact immutable bytes. The
        // bundle canonicalizes createdAt so retries are byte-for-byte stable;
        // returning the pre-canonical timestamp made validation fail closed.
        manifest: bundle.manifest,
        bundleBase64: Buffer.from(bundle.bytes).toString("base64"),
      });
    }
    yield;
    if (!endpointArtifacts.length) {
      preparedPayloads.push(payload);
      continue;
    }
    const next = {
      ...payload,
      workflow_code: attachComputeArtifactReferences(payload.workflow_code, endpointArtifacts),
    };
    preparedPayloads.push({ ...next, content_hash: contentHash(next) });
  }
  for (const staleKey of Object.keys(grants).filter((key) => !usedGrantKeys.has(key)).sort()) {
    diagnostics.push({
      severity: "error",
      rule: "compute_policy_stale_grant",
      file: "dypai/compute.json",
      loc: staleKey,
      message: `Compute policy grant does not match a javascript_code node: ${staleKey}`,
      fix_hint: "Remove the stale grant or correct the endpoint/node id before publishing.",
    });
  }
  return {
    ok: diagnostics.every((item) => item.severity !== "error"),
    payloads: preparedPayloads,
    artifacts,
    diagnostics,
    skippedNodes,
    nodePlan,
  };
}

/** Synchronous compatibility API; shares every validation and artifact step. */
export function prepareComputePushPayloads(
  payloads: EndpointPushPayload[],
  options: PrepareComputePushPayloadsOptions,
): PrepareComputePushPayloadsResult {
  const steps = prepareComputePushPayloadSteps(payloads, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

async function prepareComputePushPayloadsWithIO(
  payloads: EndpointPushPayload[],
  options: PrepareComputePushPayloadsOptions,
): Promise<PrepareComputePushPayloadsResult> {
  const yieldToIO = createCompilerYield();
  const steps = prepareComputePushPayloadSteps(payloads, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await yieldToIO();
  }
}

/**
 * Production preparation path. Exact npm dependencies are bundled into each
 * node before the immutable Compute artifact is built. The synchronous helper
 * remains available for dependency-free callers and low-level unit tests.
 */
export async function prepareComputePushPayloadsForPublish(
  payloads: EndpointPushPayload[],
  options: PrepareComputePushPayloadsOptions,
): Promise<PrepareComputePushPayloadsResult> {
  try {
    const auditCodeByNode = new Map<string, string>();
    const bundledPayloads = await bundleComputePayloadDependencies(payloads, {
      onBundledNode(endpointName, nodeId, originalCode) {
        auditCodeByNode.set(`${endpointName}/${nodeId}`, originalCode);
      },
    });
    return await prepareComputePushPayloadsWithIO(bundledPayloads, { ...options, auditCodeByNode });
  } catch (error) {
    const failure = error instanceof ComputeDependencyBundleError
      ? error
      : new ComputeDependencyBundleError(String((error as Error).message || error));
    return {
      ok: false,
      payloads,
      artifacts: [],
      skippedNodes: 1,
      nodePlan: [],
      diagnostics: [{
        severity: "error",
        rule: "compute_dependency_bundle_failed",
        endpoint: failure.endpointName || "(snapshot)",
        file: failure.endpointName || "dypai/flows",
        loc: failure.nodeId || "(npm)",
        message: `Compute npm bundle failed: ${failure.message}`,
      fix_hint: "Use an approved literal exact import such as npm:package@1.2.3. Dependencies are baked into the isolated compiler image before use.",
      }],
    };
  }
}

export function computeCapabilityGrantsFromPolicy(value: unknown): Record<string, unknown> {
  const policy = asRecord(value);
  const grants = asRecord(policy.grants);
  const v1 = policy.kind === "dypai-compute-capability-policy-v1" && policy.version === 1;
  const v2 = policy.kind === "dypai-compute-capability-policy-v2" && policy.version === 2;
  if (!v1 && !v2) {
    throw new Error("dypai/compute.json must use capability policy v1 or v2");
  }
  if (Object.keys(grants).length > 2_000) throw new Error("dypai/compute.json has too many grants");
  for (const key of Object.keys(grants)) {
    if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.:-]+$/.test(key)) {
      throw new Error(`dypai/compute.json has an invalid endpoint/node key: ${key}`);
    }
    const grant = grants[key];
    if (v1 && !Array.isArray(grant)) {
      throw new Error(`dypai/compute.json v1 grant must be an array: ${key}`);
    }
    if (v2) {
      const item = asRecord(grant);
      const unknown = Object.keys(item).filter((field) => !["capabilities", "httpAllowedHosts"].includes(field));
      if (!Object.keys(item).length || unknown.length) {
        throw new Error(`dypai/compute.json v2 grant is invalid: ${key}`);
      }
      if (!Array.isArray(item.capabilities)) {
        throw new Error(`dypai/compute.json v2 capabilities must be an array: ${key}`);
      }
      if (item.httpAllowedHosts !== undefined && !Array.isArray(item.httpAllowedHosts)) {
        throw new Error(`dypai/compute.json v2 httpAllowedHosts must be an array: ${key}`);
      }
    }
  }
  return grants;
}

export async function loadComputeCapabilityGrants(root: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(`${root}/dypai/compute.json`, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("dypai/compute.json is not valid JSON");
  }
  return computeCapabilityGrantsFromPolicy(value);
}
