import { createHash } from "node:crypto";
import {
  irToWorkflowCodeV2,
  isCapabilityCatalog,
  validateWorkflowIR,
  type CapabilityCatalog,
  type IRDiagnostic,
  type WorkflowIR,
} from "@dypai-ai/workflow-core";
import { logger } from "./logger";

export type ExecutableSource = "canonical" | "legacy";

export interface ExecutableWorkflowCode {
  schema_version?: string;
  nodes?: Array<Record<string, unknown>>;
  edges?: Array<Record<string, unknown>>;
  execution_config?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface EndpointExecutable {
  workflow: ExecutableWorkflowCode;
  source: ExecutableSource;
  workflow_hash: string | null;
  diagnostics: IRDiagnostic[];
  adapter_ok: boolean;
}

export interface EndpointRowLike {
  workflow?: unknown | null;
  workflow_hash?: string | null;
  source_hash?: string | null;
  compiler_version?: string | null;
  workflow_source?: Record<string, unknown> | null;
  workflow_registry_versions?: Record<string, unknown> | null;
  workflow_code?: ExecutableWorkflowCode | null;
  __executable_cache_key?: string | null;
  __executable_workflow?: ExecutableWorkflowCode;
  __executable_source?: ExecutableSource;
  __executable_workflow_hash?: string | null;
  __executable_diagnostics?: IRDiagnostic[];
  __executable_adapter_ok?: boolean;
}

export type EnrichedEndpoint<T extends EndpointRowLike = EndpointRowLike> = T & {
  __executable_cache_key: string | null;
  __executable_workflow: ExecutableWorkflowCode;
  __executable_source: ExecutableSource;
  __executable_workflow_hash: string | null;
  __executable_diagnostics: IRDiagnostic[];
  __executable_adapter_ok: boolean;
};

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, inner) => {
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      return Object.keys(inner as Record<string, unknown>).sort().reduce((acc, key) => {
        acc[key] = (inner as Record<string, unknown>)[key];
        return acc;
      }, {} as Record<string, unknown>);
    }
    return inner;
  });
}

export function hashWorkflow(workflow: unknown): string {
  return createHash("sha256").update(stableStringify(workflow)).digest("hex");
}

/** @deprecated Use hashWorkflow */
export const hashWorkflowIr = hashWorkflow;

function legacyFallback(
  endpoint: EndpointRowLike,
  workflowHash: string | null,
  diagnostics: IRDiagnostic[],
): EndpointExecutable {
  if (endpoint.workflow_code) {
    return {
      workflow: endpoint.workflow_code,
      source: "legacy",
      workflow_hash: workflowHash,
      diagnostics,
      adapter_ok: false,
    };
  }

  const message = diagnostics[0]?.message ?? "Endpoint workflow is invalid and no workflow_code fallback exists.";
  throw new Error(message);
}

function extractCapabilityCatalog(endpoint: EndpointRowLike): CapabilityCatalog | undefined {
  const versions = endpoint.workflow_registry_versions;
  if (!versions || typeof versions !== "object" || Array.isArray(versions)) return undefined;
  const catalog = (versions as Record<string, unknown>).capability_catalog;
  return isCapabilityCatalog(catalog) ? catalog : undefined;
}

function workflowSourceKind(endpoint: EndpointRowLike): string | null {
  const kind = endpoint.workflow_source?.kind;
  return typeof kind === "string" ? kind : null;
}

function workflowCodeMetadataString(endpoint: EndpointRowLike, key: string): string | null {
  const value = endpoint.workflow_code?.metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function storedWorkflowHash(endpoint: EndpointRowLike): string | null {
  const rowHash = (endpoint as Record<string, unknown>).workflow_hash;
  if (typeof rowHash === "string" && rowHash.length > 0) return rowHash;

  const metadata = endpoint.workflow_code?.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const compiledFrom = (metadata as Record<string, unknown>).compiled_from_workflow_hash;
    if (typeof compiledFrom === "string" && compiledFrom.length > 0) return compiledFrom;
  }
  return null;
}

function workflowCodeMatchesWorkflow(endpoint: EndpointRowLike, workflowHash: string): boolean {
  if (!endpoint.workflow_code) return false;
  const storedHash = storedWorkflowHash(endpoint);
  return storedHash === workflowHash;
}

type WorkflowHashState = "match" | "missing" | "drift" | "no_ir";

function workflowHashState(endpoint: EndpointRowLike, workflowHash: string | null): WorkflowHashState {
  if (!endpoint.workflow) return "no_ir";
  if (!workflowHash) return "missing";
  if (workflowCodeMatchesWorkflow(endpoint, workflowHash)) return "match";
  return storedWorkflowHash(endpoint) ? "drift" : "missing";
}

function executableCacheKey(endpoint: EndpointRowLike): string | null {
  if (endpoint.workflow_code) {
    const workflowCodeHash = hashWorkflow(endpoint.workflow_code);
    const workflowHash = endpoint.workflow ? hashWorkflow(endpoint.workflow) : "no-ir";
    const storedHash = storedWorkflowHash(endpoint) ?? "missing";
    const compilerVersion = endpoint.compiler_version ?? workflowCodeMetadataString(endpoint, "compiler_version") ?? "unknown";
    return "workflow_code:" + workflowCodeHash + ":workflow:" + workflowHash + ":stored:" + storedHash + ":compiler:" + compilerVersion;
  }
  if (endpoint.workflow) return "workflow_ir:" + hashWorkflow(endpoint.workflow);
  return null;
}

function logWorkflowCodeHashState(
  endpointName: string | undefined,
  endpoint: EndpointRowLike,
  workflowHash: string | null,
): void {
  const state = workflowHashState(endpoint, workflowHash);
  if (state === "no_ir") return;

  const name = endpointName ? "'" + endpointName + "'" : "endpoint";
  const compilerVersion = endpoint.compiler_version ?? workflowCodeMetadataString(endpoint, "compiler_version") ?? "unknown";
  const storedHash = storedWorkflowHash(endpoint);

  if (state === "match") {
    logger.debug("[WorkflowExecutable] " + name + ": run stored workflow_code (hash match, compiler=" + compilerVersion + ")");
    return;
  }

  logger.warn(
    "[WorkflowExecutable] " + name + ": run stored workflow_code with workflow hash " + state +
    " (compiler=" + compilerVersion + ", stored=" + (storedHash ?? "missing") + ", current=" + (workflowHash ?? "missing") + ")",
  );
}

function logResolution(
  endpointName: string | undefined,
  source: ExecutableSource,
  details: {
    adapter_ok: boolean;
    has_workflow: boolean;
    ir_fallback: boolean;
    precompiled?: boolean;
    workflow_source_kind: string | null;
    cached?: boolean;
  },
): void {
  const name = endpointName ? `'${endpointName}'` : "endpoint";
  const origin = details.workflow_source_kind ? ` origin=${details.workflow_source_kind}` : "";
  const cache = details.cached ? " (cached)" : "";

  if (details.precompiled) {
    logger.info(
      `[WorkflowExecutable] ${name}: stored workflow_code (precompiled hash match)${origin}${cache}`,
    );
    return;
  }

  if (source === "canonical") {
    logger.info(
      `[WorkflowExecutable] ${name}: IR → workflow_code at runtime${origin}${cache}`,
    );
    return;
  }

  if (details.ir_fallback) {
    logger.warn(
      `[WorkflowExecutable] ${name}: IR invalid — fallback to stored workflow_code${cache}`,
    );
    return;
  }

  logger.info(
    `[WorkflowExecutable] ${name}: run stored workflow_code${details.has_workflow ? " (IR present)" : " (no IR column)"}${origin}${cache}`,
  );
}

export function describeExecutableResolution(endpoint: EndpointRowLike): {
  source: ExecutableSource;
  adapter_ok: boolean;
  has_workflow: boolean;
  has_workflow_code: boolean;
  workflow_source_kind: string | null;
  ir_fallback: boolean;
} {
  const enriched = ensureEndpointExecutable(endpoint);
  const has_workflow = Boolean(endpoint.workflow);
  return {
    source: enriched.__executable_source ?? "legacy",
    adapter_ok: enriched.__executable_adapter_ok ?? true,
    has_workflow,
    has_workflow_code: Boolean(endpoint.workflow_code),
    workflow_source_kind: workflowSourceKind(endpoint),
    ir_fallback: has_workflow && enriched.__executable_source === "legacy" && enriched.__executable_adapter_ok === false,
  };
}

/** Log which executable path the engine will run (IR compile vs legacy workflow_code). */
export function logExecutableResolution(
  endpoint: EndpointRowLike,
  context: { endpointName?: string; requestId?: string } = {},
): void {
  const info = describeExecutableResolution(endpoint);
  const prefix = context.requestId ? `[${context.requestId}] ` : "";
  const name = context.endpointName;

  if (info.source === "canonical") {
    logger.info(
      `${prefix}[WorkflowExecutable] ${name ? `'${name}'` : "endpoint"}: run compiled IR → workflow_code` +
      (info.workflow_source_kind ? ` (origin: ${info.workflow_source_kind})` : ""),
    );
    return;
  }

  if (info.ir_fallback) {
    logger.warn(
      `${prefix}[WorkflowExecutable] ${name ? `'${name}'` : "endpoint"}: run stored workflow_code (IR fallback)`,
    );
    return;
  }

  if (info.has_workflow && info.source === "legacy" && info.adapter_ok) {
    logger.info(
      `${prefix}[WorkflowExecutable] ${name ? `'${name}'` : "endpoint"}: run stored workflow_code (precompiled)`,
    );
    return;
  }

  logger.info(
    `${prefix}[WorkflowExecutable] ${name ? `'${name}'` : "endpoint"}: run stored workflow_code only (no IR)`,
  );
}

export function resolveEndpointExecutable(
  endpoint: EndpointRowLike,
  context: { endpointName?: string } = {},
): EndpointExecutable {
  if (endpoint.workflow_code) {
    const workflowHash = endpoint.workflow ? hashWorkflow(endpoint.workflow) : null;
    logWorkflowCodeHashState(context.endpointName, endpoint, workflowHash);
    logResolution(context.endpointName, "legacy", {
      adapter_ok: true,
      has_workflow: Boolean(endpoint.workflow),
      ir_fallback: false,
      workflow_source_kind: workflowSourceKind(endpoint),
    });
    return {
      workflow: endpoint.workflow_code,
      source: "legacy",
      workflow_hash: workflowHash,
      diagnostics: [],
      adapter_ok: true,
    };
  }

  if (endpoint.workflow) {
    // The engine's legacy IR adapter predates the v2 query ABI. Never let it
    // drop that opt-in or generate a legacy [0] response around an object.
    const querySteps = (endpoint.workflow as { steps?: any[] }).steps || [];
    if (querySteps.some(step => step.node === "dypai.db" && step.operation === "query"
      && (step.config?.resultContractVersion ?? step.config?.result_contract_version) !== undefined)) {
      throw Object.assign(new Error("DB_RESULT_CONTRACT_REQUIRES_COMPILED_WORKFLOW: republish with a compatible compiler; the legacy IR adapter cannot execute versioned SQL contracts."), { code: "DB_RESULT_CONTRACT_REQUIRES_COMPILED_WORKFLOW" });
    }
    const workflowHash = hashWorkflow(endpoint.workflow);
    const capabilityCatalog = extractCapabilityCatalog(endpoint);

    if (
      endpoint.__executable_workflow &&
      endpoint.__executable_source === "canonical" &&
      endpoint.__executable_workflow_hash === workflowHash
    ) {
      return {
        workflow: endpoint.__executable_workflow,
        source: "canonical",
        workflow_hash: workflowHash,
        diagnostics: endpoint.__executable_diagnostics ?? [],
        adapter_ok: endpoint.__executable_adapter_ok ?? true,
      };
    }

    const validation = validateWorkflowIR(endpoint.workflow, {
      capabilityCatalog,
    });
    if (!validation.ok) {
      const resolved = legacyFallback(endpoint, workflowHash, validation.diagnostics);
      logResolution(context.endpointName, resolved.source, {
        adapter_ok: resolved.adapter_ok,
        has_workflow: true,
        ir_fallback: true,
        workflow_source_kind: workflowSourceKind(endpoint),
      });
      return resolved;
    }

    const workflow = endpoint.workflow as WorkflowIR;
    // TODO(engine-ir-runtime): Analyze the cost of executing Workflow IR natively
    // instead of compiling it to workflow_code here. This would likely touch the
    // orchestrator, graph scheduler, worker payloads, webhooks, schedules, agent
    // tools, placeholders, returns, and runtime diagnostics.
    const adapted = irToWorkflowCodeV2(workflow, {
      capabilityCatalog,
    });
    if (!adapted.ok || !adapted.value) {
      const resolved = legacyFallback(endpoint, workflowHash, [
        ...validation.diagnostics,
        ...adapted.diagnostics,
      ]);
      logResolution(context.endpointName, resolved.source, {
        adapter_ok: resolved.adapter_ok,
        has_workflow: true,
        ir_fallback: true,
        workflow_source_kind: workflowSourceKind(endpoint),
      });
      return resolved;
    }

    logResolution(context.endpointName, "canonical", {
      adapter_ok: true,
      has_workflow: true,
      ir_fallback: false,
      workflow_source_kind: workflowSourceKind(endpoint),
    });
    // The pinned @dypai-ai/workflow-core may predate `expectations` and drop
    // them while adapting IR → workflow_code (DYP-266). The rules the flow
    // declared travel verbatim regardless; the orchestrator validates them
    // before the first node runs, so a stale adapter can never turn an
    // expectation into a silent success.
    const irExpectations = (workflow as { expectations?: unknown }).expectations;
    const executable = irExpectations !== undefined && irExpectations !== null
      ? { ...(adapted.value as ExecutableWorkflowCode), expectations: irExpectations }
      : (adapted.value as ExecutableWorkflowCode);
    return {
      workflow: executable,
      source: "canonical",
      workflow_hash: workflowHash,
      diagnostics: adapted.diagnostics,
      adapter_ok: true,
    };
  }

  throw new Error("Endpoint has neither workflow nor workflow_code.");
}

export function enrichEndpointWithExecutable<T extends EndpointRowLike>(endpoint: T): EnrichedEndpoint<T> {
  const executable = resolveEndpointExecutable(endpoint);
  return {
    ...endpoint,
    __executable_cache_key: executableCacheKey(endpoint),
    __executable_workflow: executable.workflow,
    __executable_source: executable.source,
    __executable_workflow_hash: executable.workflow_hash,
    __executable_diagnostics: executable.diagnostics,
    __executable_adapter_ok: executable.adapter_ok,
  };
}

export function ensureEndpointExecutable<T extends EndpointRowLike>(endpoint: T): EnrichedEndpoint<T> {
  if (!endpoint) return endpoint as EnrichedEndpoint<T>;

  const cacheKey = executableCacheKey(endpoint);
  if (endpoint.__executable_workflow && endpoint.__executable_cache_key === cacheKey) {
    return endpoint as EnrichedEndpoint<T>;
  }

  return enrichEndpointWithExecutable(endpoint);
}

export function getEndpointExecutableWorkflow(endpoint: EndpointRowLike): ExecutableWorkflowCode {
  return ensureEndpointExecutable(endpoint).__executable_workflow
    ?? resolveEndpointExecutable(endpoint).workflow;
}

export function tryGetEndpointExecutableWorkflow(endpoint: EndpointRowLike): ExecutableWorkflowCode | null {
  try {
    return getEndpointExecutableWorkflow(endpoint);
  } catch {
    return null;
  }
}

/** Normalize a DB endpoint row (snake_case columns) for executable resolution. */
export function executableFromEndpointRow(row: Record<string, unknown>): ExecutableWorkflowCode {
  return getEndpointExecutableWorkflow({
    workflow: row.workflow as EndpointRowLike["workflow"],
    workflow_hash: row.workflow_hash as EndpointRowLike["workflow_hash"],
    source_hash: row.source_hash as EndpointRowLike["source_hash"],
    compiler_version: row.compiler_version as EndpointRowLike["compiler_version"],
    workflow_source: row.workflow_source as EndpointRowLike["workflow_source"],
    workflow_registry_versions: row.workflow_registry_versions as EndpointRowLike["workflow_registry_versions"],
    workflow_code: row.workflow_code as EndpointRowLike["workflow_code"],
  });
}
