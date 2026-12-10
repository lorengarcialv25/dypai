import { createCompilerYield } from "./compilerYield";
import {
  filterCatalogForCompile,
  formatSourceLocation,
  irToWorkflowCodeV2,
  isCapabilityCatalog,
  legacyYamlToIr,
  validateWorkflowIR,
  type CapabilityCatalog,
  type IRDiagnostic,
  type WorkflowIR,
} from "@dypai-ai/workflow-core";
import type { AutomationDefinition, FlowDefinition } from "@dypai-ai/flow";
import { compileFlowFile, sandboxEnabled, type FlowCompileDiagnostic } from "./flowCompiler";
import { BACKEND_COMPILER_VERSION } from "./version";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import YAML from "yaml";
import type { BackendDiagnostic } from "./types";
import {
  collectWorkflowDbSqlChecks,
  validateWorkflowDbSchema,
  type DbSqlCheck,
  type SchemaSnapshot,
} from "./validateDbSchema";
import {
  validateWorkflowStorageBuckets,
  type BucketsSnapshot,
} from "./validateStorageBuckets";
import { validateSnapshotAgentTools } from "./validateAgentTools";
import { validateWorkflowWebhookVerify } from "./validateWebhookVerify";
import {
  collectStaticStorageBucketsFromFlowSource,
  collectStaticStorageBucketsFromIr,
  lintAdaptedWorkflowNodes,
  lintWorkflowIr,
  workflowNodeLintToBackend,
} from "./workflowNodeLint";
import { lintQueryContractEngineSupport } from "./queryContractSupport";

/**
 * Convex-style backend compile model (P0):
 * - `.flow.ts` is source code (authoring).
 * - `dypai/types/endpoints.gen.ts` is the generated developer-facing API.
 * - `workflow_code` is the runtime/deployment artifact (draft/live rows).
 * - One snapshot → one bulk compile → many push payloads.
 * - Disk cache (`dypai/compiled/`) is NOT part of P0; MCP may cache in-memory between diff/push.
 * - The engine executes `workflow_code`, not Flow source (IR compile is fallback only).
 */

export { BACKEND_COMPILER_VERSION };
export const DEFAULT_FLOW_COMPILE_CONCURRENCY = 8;

export type EffectiveWorkflowSource = "flow" | "legacy-yaml";

export type EffectiveWorkflowEntry = {
  name: string;
  source: EffectiveWorkflowSource;
  file: string;
  workflow: WorkflowIR;
  shadowed?: {
    source: EffectiveWorkflowSource;
    file: string;
  };
};

export type EffectiveEndpointContract = {
  name: string;
  source: EffectiveWorkflowSource;
  file: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  auth_mode?: string;
  trigger_type?: "http_api" | "webhook" | "schedule";
  shadowed?: {
    source: EffectiveWorkflowSource;
    file: string;
  };
};

export type ResolvedEffectiveEndpoint = EffectiveWorkflowEntry & {
  workflowCode: Record<string, unknown>;
};

export type ResolveEffectiveEndpointOutcome =
  | { status: "resolved"; value: ResolvedEffectiveEndpoint }
  | { status: "not_found" }
  | { status: "adapt_failed"; entry: EffectiveWorkflowEntry; diagnostics: BackendDiagnostic[] };

export type EndpointPushPayload = {
  name: string;
  method: string;
  description?: string;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  response_cardinality?: string;
  allowed_roles: string[];
  is_tool: boolean;
  tool_description?: string;
  /** First subfolder under dypai/flows/, mirroring dypai/endpoints/<group>/ layout. */
  group_name?: string;
  group_id?: string;
  workflow: WorkflowIR;
  workflow_code: Record<string, unknown>;
  workflow_source: { kind: string; file: string };
  workflow_registry_versions: Record<string, unknown>;
  execution_config: Record<string, unknown>;
  content_hash: string;
  source_hash?: string;
  workflow_hash?: string;
  compiler_version?: string;
  /**
   * Entry + transitive `dypai/flows/_shared` deps for this endpoint.
   * Lateral MCP metadata (stripped before engine create/update).
   */
  source_files?: string[];
};

export type FlowCompileItem = {
  rel: string;
  full: string;
  ok: boolean;
  sourceHash: string;
  sourceFiles: string[];
  workflow?: WorkflowIR;
  definition?: FlowDefinition;
  automation?: AutomationDefinition;
  diagnostics: IRDiagnostic[];
};

export type CompiledAutomationMetadata = {
  name: string;
  title?: string;
  description?: string;
  source_file: string;
  trigger_type: "schedule" | "webhook";
  endpoint_name: string;
  requirements: AutomationDefinition["requirements"];
  notification_rules: AutomationDefinition["notifications"];
  history?: AutomationDefinition["history"];
};

export type LegacyYamlItem = {
  rel: string;
  ok: boolean;
  workflow?: WorkflowIR;
  diagnostics: IRDiagnostic[];
};

export type FlowCompileMeta = {
  sourceHash: string;
  sourceFiles: string[];
  definition?: FlowDefinition;
  automation?: AutomationDefinition;
};

export type AdaptedWorkflowCode = {
  ok: boolean;
  workflowCode?: Record<string, unknown>;
  diagnostics: IRDiagnostic[];
};

export type EffectiveBackendSnapshotTimings = {
  catalogMs: number;
  legacyMs: number;
  flowCompileMs: number;
  shadowMetaMs: number;
  adaptMs: number;
  flowCompileCalls: number;
  flowFileCount: number;
};

export type EffectiveBackendSnapshot = {
  catalog: CapabilityCatalog | null;
  nodeTypes?: Set<string>;
  catalogHash: string | null;
  legacyItems: LegacyYamlItem[];
  flowItems: FlowCompileItem[];
  effectiveEntries: EffectiveWorkflowEntry[];
  compileMetaByFile: Map<string, FlowCompileMeta>;
  shadowMetaByFile: Map<string, ShadowYamlMetadata>;
  adaptedByEntryFile: Map<string, AdaptedWorkflowCode>;
  reusedPushPayloads: Map<string, EndpointPushPayload>;
  recompiledFlowFiles: string[];
  reusedFlowFiles: string[];
  timings: EffectiveBackendSnapshotTimings;
};

export type CompileSnapshotOptions = {
  endpointFilter?: string;
};

export type PushPayloadBuildContext = Pick<
  EffectiveBackendSnapshot,
  "catalog" | "compileMetaByFile" | "shadowMetaByFile" | "adaptedByEntryFile"
>;

export type EffectivePushPayloadsResult = {
  ok: boolean;
  flowEndpointCount: number;
  payloads: EndpointPushPayload[];
  automations: CompiledAutomationMetadata[];
  diagnostics: BackendDiagnostic[];
  failedEndpoints: string[];
};

export function flowCompileConcurrency(): number {
  const raw = process.env.DYPAI_FLOW_COMPILE_CONCURRENCY;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_FLOW_COMPILE_CONCURRENCY;
}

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

export function hashFileContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fn(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export async function loadCapabilityCatalog(root: string): Promise<CapabilityCatalog | null> {
  try {
    const raw = await readFile(join(root, "dypai", "capability-catalog.json"), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return isCapabilityCatalog(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** @deprecated Use filterCatalogForCompile from @dypai-ai/workflow-core */
export function capabilityCatalogForCompiler(catalog: CapabilityCatalog | null): CapabilityCatalog | null {
  return filterCatalogForCompile(catalog);
}

function catalogCompileOptions(catalog: CapabilityCatalog | null) {
  const compileCatalog = filterCatalogForCompile(catalog);
  return compileCatalog ? { capabilityCatalog: compileCatalog } : {};
}

export function buildWorkflowRegistryVersions(catalog: CapabilityCatalog | null): Record<string, unknown> {
  if (!catalog) return {};
  return {
    capability_catalog: catalog.version ?? "capability-catalog.v1",
    capability_catalog_hash: catalog.content_hash,
  };
}

function stableContentHash(parts: Record<string, unknown>): string {
  // Use the key-sorting stableStringify (same as hashWorkflow) so content_hash is
  // independent of object key order — otherwise two byte-identical compiles could
  // hash differently and defeat downstream idempotency/caching.
  return createHash("sha256").update(stableStringify(parts)).digest("hex").slice(0, 16);
}

function normalizeEndpointName(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function endpointNameFromYamlPath(path: string) {
  const fileName = path.split("/").pop() || path;
  return fileName.replace(/\.(ya?ml|json)$/i, "");
}

function endpointNameFromSourcePath(path: string) {
  const fileName = path.split("/").pop() || path;
  return fileName.replace(/\.(flow|automation)\.ts$/i, "");
}

function endpointNameFromFlowPath(path: string) {
  return endpointNameFromSourcePath(path);
}

/** Same rule as API `_endpoint_group_name`: first path segment under the base folder. */
export function backendGroupNameFromPath(path: string, basePrefix: "dypai/endpoints" | "dypai/flows"): string | undefined {
  const prefix = `${basePrefix}/`;
  if (!path.startsWith(prefix)) return undefined;
  const rel = path.slice(prefix.length);
  const parts = rel.split("/");
  if (parts.length <= 1) return undefined;
  return parts[0] || undefined;
}

export function flowGroupNameFromPath(path: string): string | undefined {
  return backendGroupNameFromPath(path, "dypai/flows");
}

type CompilerIRDiagnostic = IRDiagnostic & Pick<FlowCompileDiagnostic, "details">;

function irDiagnosticToBackend(
  diagnostic: CompilerIRDiagnostic,
  endpoint?: string,
  file?: string,
): BackendDiagnostic {
  const location = {
    ...diagnostic.location,
    file: diagnostic.location?.file || file,
  };
  const loc =
    formatSourceLocation(location)
    || diagnostic.location?.yamlPath
    || diagnostic.location?.stepId
    || diagnostic.path;
  return {
    severity: diagnostic.severity,
    rule: diagnostic.rule.startsWith("ir_") ? diagnostic.rule : `ir_${diagnostic.rule}`,
    endpoint,
    file: location.file,
    loc,
    message: diagnostic.message,
    fix_hint: diagnostic.fixHint,
    ...(diagnostic.details ? { details: diagnostic.details } : {}),
  };
}

function authModeFromWorkflow(workflow: WorkflowIR): string | undefined {
  switch (workflow.auth.mode) {
    case "jwt":
      return "jwt";
    case "public":
      return "public";
    case "api_key":
      return "api_key";
    default:
      return undefined;
  }
}

function triggerTypeFromWorkflow(workflow: WorkflowIR): EffectiveEndpointContract["trigger_type"] {
  switch (workflow.trigger.type) {
    case "http":
      return "http_api";
    case "webhook":
      return "webhook";
    case "schedule":
      return "schedule";
    default:
      return undefined;
  }
}

function methodFromWorkflow(workflow: WorkflowIR): EffectiveEndpointContract["method"] {
  if (workflow.trigger.type === "http") return workflow.trigger.method;
  return "POST";
}

function allowedRolesFromWorkflow(workflow: WorkflowIR): string[] {
  if (workflow.auth.mode === "public") return [];
  if (workflow.auth.mode === "jwt") {
    return workflow.auth.allowedRoles ?? [];
  }
  return [];
}

/** Map flow/IR cardinality to the API enum (rejects legacy aliases like "array"). */
export function responseCardinalityForPush(cardinality?: string): "single" | "many" | "zero_or_one" | undefined {
  if (!cardinality || cardinality === "none") return undefined;
  if (cardinality === "array") return "many";
  if (cardinality === "one") return "single";
  if (cardinality === "single" || cardinality === "many" || cardinality === "zero_or_one") {
    return cardinality;
  }
  return undefined;
}

type ShadowYamlMetadata = {
  description?: string;
  is_tool?: boolean;
  tool_description?: string;
  allowed_roles?: string[];
  response_cardinality?: string;
};

async function loadShadowYamlMetadata(root: string, shadowedFile?: string): Promise<ShadowYamlMetadata> {
  if (!shadowedFile) return {};
  try {
    const raw = await readFile(join(root, shadowedFile), "utf-8");
    const doc = YAML.parse(raw) as Record<string, unknown>;
    return {
      description: typeof doc.description === "string" ? doc.description.trim() : undefined,
      is_tool: doc.tool === true,
      tool_description: typeof doc.tool_description === "string" ? doc.tool_description : undefined,
      allowed_roles: Array.isArray(doc.allowed_roles) ? doc.allowed_roles.filter((item) => typeof item === "string") : undefined,
      response_cardinality: typeof doc.response_cardinality === "string" ? doc.response_cardinality : undefined,
    };
  } catch {
    return {};
  }
}

function enrichWorkflowCodeMetadata(
  workflowCode: Record<string, unknown>,
  meta: {
    sourceHash: string;
    workflowHash: string;
    compilerVersion: string;
    source: { kind: string; file: string };
    automation?: {
      name: string;
      title?: string;
      description?: string;
      history?: AutomationDefinition["history"];
      trigger_type?: "schedule" | "webhook";
      source_file?: string;
      requirements?: AutomationDefinition["requirements"];
      notification_rules?: AutomationDefinition["notifications"];
    };
  },
): Record<string, unknown> {
  const existing = workflowCode.metadata && typeof workflowCode.metadata === "object" && !Array.isArray(workflowCode.metadata)
    ? workflowCode.metadata as Record<string, unknown>
    : {};
  return {
    ...workflowCode,
    metadata: {
      ...existing,
      source_hash: meta.sourceHash,
      compiled_from_workflow_hash: meta.workflowHash,
      compiler_version: meta.compilerVersion,
      source: meta.source,
      ...(meta.automation ? { automation: meta.automation } : {}),
    },
  };
}

export function workflowToEffectiveContract(entry: EffectiveWorkflowEntry): EffectiveEndpointContract {
  return {
    name: entry.workflow.name,
    source: entry.source,
    file: entry.file,
    method: methodFromWorkflow(entry.workflow),
    input: entry.workflow.inputSchema,
    output: entry.workflow.outputSchema,
    auth_mode: authModeFromWorkflow(entry.workflow),
    trigger_type: triggerTypeFromWorkflow(entry.workflow),
    shadowed: entry.shadowed,
  };
}

async function collectFlowFiles(
  root: string,
  dir = join(root, "dypai", "flows"),
  base = "dypai/flows",
  acc: string[] = [],
): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const rel = `${base}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      // _shared holds compile-time helpers, never endpoint entrypoints.
      if (rel === "dypai/flows/_shared" || rel.startsWith("dypai/flows/_shared/")) continue;
      await collectFlowFiles(root, full, rel, acc);
    } else if (entry.isFile() && /\.flow\.ts$/i.test(entry.name)) {
      acc.push(rel);
    }
  }
  return acc.sort((a, b) => a.localeCompare(b));
}

async function collectAutomationFiles(
  root: string,
  dir = join(root, "dypai", "automations"),
  base = "dypai/automations",
  acc: string[] = [],
): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const rel = `${base}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectAutomationFiles(root, full, rel, acc);
    } else if (entry.isFile() && /\.automation\.ts$/i.test(entry.name)) {
      acc.push(rel);
    }
  }
  return acc.sort((a, b) => a.localeCompare(b));
}

async function collectEndpointYamlFiles(
  root: string,
  dir = join(root, "dypai", "endpoints"),
  base = "dypai/endpoints",
  acc: string[] = [],
): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const rel = `${base}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectEndpointYamlFiles(root, full, rel, acc);
    } else if (entry.isFile() && /\.(ya?ml)$/i.test(entry.name)) {
      acc.push(rel);
    }
  }
  return acc.sort((a, b) => a.localeCompare(b));
}

function buildEffectiveEntries(
  legacyItems: LegacyYamlItem[],
  flowItems: FlowCompileItem[],
): EffectiveWorkflowEntry[] {
  const byName = new Map<string, EffectiveWorkflowEntry>();

  for (const item of legacyItems) {
    if (!item.ok || !item.workflow) continue;
    byName.set(item.workflow.name, {
      name: item.workflow.name,
      source: "legacy-yaml",
      file: item.rel,
      workflow: item.workflow,
    });
  }

  for (const item of flowItems) {
    if (!item.ok || !item.workflow) continue;
    const name = item.workflow.name || endpointNameFromFlowPath(item.rel);
    const existing = byName.get(name);
    byName.set(name, {
      name,
      source: "flow",
      file: item.rel,
      workflow: item.workflow,
      shadowed: existing ? { source: existing.source, file: existing.file } : undefined,
    });
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function compileFlows(
  root: string,
  catalog: CapabilityCatalog | null = null,
  options: { concurrency?: number } = {},
): Promise<{ items: FlowCompileItem[]; compileCalls: number }> {
  // Compute the catalog hash LOCALLY from the filtered catalog the compiler
  // actually uses — NOT catalog.content_hash, which is optional on
  // CapabilityCatalog: a missing/duplicate content_hash would collapse to null
  // and let two different catalogs (or catalog-vs-no-catalog) share a cache key
  // → a cross-tenant stale hit with the wrong capability registry baked in.
  const compileCatalog = filterCatalogForCompile(catalog);
  const compileOptions = compileCatalog ? { capabilityCatalog: compileCatalog } : {};
  const catalogHash = compileCatalog ? hashWorkflow(compileCatalog) : null;
  const files = [
    ...(await collectFlowFiles(root)),
    ...(await collectAutomationFiles(root)),
  ];
  // When the sandbox is on, dispatch is bounded by the process pool; running 8
  // concurrent CPU-bound imports on a 1-core limit just thrashes. The pool size
  // env governs the real parallelism, so cap the map at it to avoid over-queueing.
  const poolBound = sandboxEnabled()
    ? Math.max(1, Number(process.env.DYPAI_FLOW_WORKER_POOL_SIZE) || 2)
    : flowCompileConcurrency();
  const concurrency = options.concurrency ?? poolBound;
  let compileCalls = 0;

  const items = await mapWithConcurrency(files, concurrency, async (rel) => {
    compileCalls += 1;
    const full = join(root, rel);
    const result = await compileFlowFile(full, {
      adapt: false,
      relPath: rel,
      projectRoot: root,
      catalogHash,
      ...compileOptions,
    });
    const diagnostics = result.diagnostics.map((item: FlowCompileDiagnostic) => ({
      severity: item.severity,
      rule: item.rule,
      message: item.message,
      fixHint: item.fixHint,
      ...(item.details ? { details: item.details } : {}),
      location: item.file || item.line || item.column
        ? {
            ...(item.file ? { file: item.file } : {}),
            ...(typeof item.line === "number" ? { line: item.line } : {}),
            ...(typeof item.column === "number" ? { column: item.column } : {}),
          }
        : undefined,
    } satisfies CompilerIRDiagnostic));

    const sourceFiles = Array.isArray(result.sourceFiles) && result.sourceFiles.length
      ? result.sourceFiles
      : [rel];

    return {
      rel,
      full,
      ok: result.ok && Boolean(result.workflow),
      sourceHash: result.sourceHash ?? hashFileContent(await readFile(full, "utf-8").catch(() => "")),
      sourceFiles,
      workflow: result.workflow,
      definition: result.definition,
      automation: result.automation,
      diagnostics,
    } satisfies FlowCompileItem;
  });

  return { items, compileCalls };
}

export async function loadLegacyYamlAsIR(root: string): Promise<LegacyYamlItem[]> {
  const files = await collectEndpointYamlFiles(root);
  const imported: LegacyYamlItem[] = [];

  for (const rel of files) {
    const raw = await readFile(join(root, rel), "utf-8");
    const result = legacyYamlToIr(raw, { file: rel });
    imported.push({
      rel,
      ok: result.ok && Boolean(result.value),
      workflow: result.value,
      diagnostics: result.diagnostics,
    });
  }

  return imported;
}

export async function compileEffectiveBackendSnapshot(
  root: string,
  _options: CompileSnapshotOptions = {},
): Promise<EffectiveBackendSnapshot> {
  const catalogStarted = Date.now();
  const catalog = await loadCapabilityCatalog(root);
  let nodeTypes: Set<string> | undefined;
  try {
    const nodeCatalog = JSON.parse(await readFile(join(root, "dypai", "node-catalog.json"), "utf-8"));
    if (nodeCatalog?.nodes && typeof nodeCatalog.nodes === "object" && !Array.isArray(nodeCatalog.nodes)) {
      nodeTypes = new Set(Object.keys(nodeCatalog.nodes));
    }
  } catch { /* Older snapshots may not include the engine node catalog. */ }
  const catalogHash = catalog?.content_hash ?? null;
  const catalogOptions = catalogCompileOptions(catalog);

  const legacyStarted = Date.now();
  const legacyItems = await loadLegacyYamlAsIR(root);

  const flowStarted = Date.now();
  const { items: flowItems, compileCalls } = await compileFlows(root, catalog);
  const effectiveEntries = buildEffectiveEntries(legacyItems, flowItems.filter((item) => item.ok && item.workflow));

  const compileMetaByFile = new Map<string, FlowCompileMeta>();
  for (const item of flowItems) {
    compileMetaByFile.set(item.rel, {
      sourceHash: item.sourceHash,
      sourceFiles: item.sourceFiles,
      definition: item.definition,
      automation: item.automation,
    });
  }

  const shadowStarted = Date.now();
  const shadowMetaByFile = new Map<string, ShadowYamlMetadata>();
  const shadowFiles = new Set(
    effectiveEntries
      .map((entry) => entry.shadowed?.file)
      .filter((file): file is string => Boolean(file)),
  );
  await Promise.all([...shadowFiles].map(async (file) => {
    shadowMetaByFile.set(file, await loadShadowYamlMetadata(root, file));
  }));

  const adaptStarted = Date.now();
  const adaptedByEntryFile = new Map<string, AdaptedWorkflowCode>();
  for (const entry of effectiveEntries) {
    if (entry.source !== "flow") continue;
    const adapted = irToWorkflowCodeV2(entry.workflow, catalogOptions);
    adaptedByEntryFile.set(entry.file, {
      ok: adapted.ok && Boolean(adapted.value),
      workflowCode: adapted.value ?? undefined,
      diagnostics: adapted.diagnostics,
    });
  }

  return {
    catalog,
    nodeTypes,
    catalogHash,
    legacyItems,
    flowItems,
    effectiveEntries,
    compileMetaByFile,
    shadowMetaByFile,
    adaptedByEntryFile,
    reusedPushPayloads: new Map(),
    recompiledFlowFiles: flowItems.filter((item) => item.ok).map((item) => item.rel),
    reusedFlowFiles: [],
    timings: {
      catalogMs: Date.now() - catalogStarted,
      legacyMs: Date.now() - legacyStarted,
      flowCompileMs: Date.now() - flowStarted,
      shadowMetaMs: Date.now() - shadowStarted,
      adaptMs: Date.now() - adaptStarted,
      flowCompileCalls: compileCalls,
      flowFileCount: flowItems.length,
    },
  };
}

export function buildEndpointPushPayloadFromEntry(
  entry: EffectiveWorkflowEntry,
  ctx: PushPayloadBuildContext,
): { ok: true; row: EndpointPushPayload } | { ok: false; diagnostics: BackendDiagnostic[] } {
  if (entry.source !== "flow") {
    return {
      ok: false,
      diagnostics: [{
        severity: "error",
        rule: "push_payload_requires_flow",
        endpoint: entry.name,
        file: entry.file,
        message: `push-payload is only for flow-authored endpoints; '${entry.name}' is legacy YAML.`,
      }],
    };
  }

  const adapted = ctx.adaptedByEntryFile.get(entry.file);
  if (!adapted?.ok || !adapted.workflowCode) {
    const diagnostics = (adapted?.diagnostics ?? []).map((item) => irDiagnosticToBackend(item, entry.name, entry.file));
    return { ok: false, diagnostics };
  }

  const compileMeta = ctx.compileMetaByFile.get(entry.file);
  const flowEndpointMeta = compileMeta?.definition?.endpoint;
  const automationMeta = compileMeta?.automation;
  const shadowMeta = entry.shadowed?.file
    ? (ctx.shadowMetaByFile.get(entry.shadowed.file) ?? {})
    : {};

  const sourceFile = entry.file.startsWith("dypai/")
    ? entry.file
    : automationMeta
      ? `dypai/automations/${entry.file}`
      : `dypai/flows/${entry.file}`;
  const workflowHash = hashWorkflow(entry.workflow);
  const sourceHash = compileMeta?.sourceHash ?? hashWorkflow({ file: sourceFile });
  const workflowSource = {
    kind: automationMeta ? "automation-ts" : "flow-ts",
    file: sourceFile,
  };

  const workflowCode = enrichWorkflowCodeMetadata(adapted.workflowCode, {
    sourceHash,
    workflowHash,
    compilerVersion: BACKEND_COMPILER_VERSION,
    source: workflowSource,
    ...(automationMeta ? {
      automation: {
        name: automationMeta.name,
        title: automationMeta.title,
        description: automationMeta.description,
        history: automationMeta.history,
        trigger_type: automationMeta.trigger?.type === "webhook" ? "webhook" : "schedule",
        source_file: sourceFile,
        requirements: automationMeta.requirements,
        notification_rules: automationMeta.notifications,
      },
    } : {}),
  });

  const executionConfig = (workflowCode.execution_config as Record<string, unknown> | undefined) ?? {
    triggers: {
      http_api: { enabled: true, auth_mode: authModeFromWorkflow(entry.workflow) || "jwt" },
      webhook: { enabled: false, path: "" },
      schedule: { enabled: false },
    },
  };

  const groupName = flowGroupNameFromPath(entry.file);

  const row: EndpointPushPayload = {
    name: entry.workflow.name,
    method: methodFromWorkflow(entry.workflow),
    input: entry.workflow.inputSchema,
    output: entry.workflow.outputSchema,
    response_cardinality:
      responseCardinalityForPush(entry.workflow.response.cardinality)
      ?? responseCardinalityForPush(shadowMeta.response_cardinality),
    allowed_roles: shadowMeta.allowed_roles ?? allowedRolesFromWorkflow(entry.workflow),
    is_tool: flowEndpointMeta?.isTool === true || shadowMeta.is_tool === true,
    ...(flowEndpointMeta?.toolDescription || shadowMeta.tool_description
      ? { tool_description: flowEndpointMeta?.toolDescription ?? shadowMeta.tool_description }
      : {}),
    ...(flowEndpointMeta?.description || shadowMeta.description || automationMeta?.description
      ? { description: flowEndpointMeta?.description ?? shadowMeta.description ?? automationMeta?.description }
      : {}),
    ...(groupName ? { group_name: groupName } : {}),
    workflow: entry.workflow,
    workflow_source: workflowSource,
    workflow_registry_versions: buildWorkflowRegistryVersions(ctx.catalog),
    workflow_code: workflowCode,
    execution_config: executionConfig,
    content_hash: stableContentHash({
      workflow: entry.workflow,
      workflow_code: workflowCode,
      input: entry.workflow.inputSchema,
      output: entry.workflow.outputSchema,
    }),
    source_hash: sourceHash,
    workflow_hash: workflowHash,
    compiler_version: BACKEND_COMPILER_VERSION,
    source_files: compileMeta?.sourceFiles?.length ? compileMeta.sourceFiles : [sourceFile],
  };

  return { ok: true, row };
}

export async function buildEffectiveWorkflowSet(root: string): Promise<EffectiveWorkflowEntry[]> {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  return snapshot.effectiveEntries;
}

export async function buildEffectiveEndpointContracts(root: string): Promise<EffectiveEndpointContract[]> {
  const set = await buildEffectiveWorkflowSet(root);
  return set.map(workflowToEffectiveContract);
}

export type ValidateEffectiveResult = {
  diagnostics: BackendDiagnostic[];
  // Free-SQL queries ready for the MCP to PREPARE against the live schema
  // (Carril B). Empty when there are no db.query steps.
  sqlChecks: DbSqlCheck[];
};

function* validateEffectiveBackendSnapshotSteps(
  snapshot: EffectiveBackendSnapshot,
  options: { schemaSnapshot?: SchemaSnapshot | null; bucketsSnapshot?: BucketsSnapshot | null } = {},
): Generator<void, ValidateEffectiveResult> {
  const catalogOptions = catalogCompileOptions(snapshot.catalog);
  const diagnostics: BackendDiagnostic[] = [];
  const sqlChecks: DbSqlCheck[] = [];

  for (const item of snapshot.legacyItems) {
    yield;
    for (const diagnostic of item.diagnostics) {
      diagnostics.push(irDiagnosticToBackend(
        diagnostic,
        item.workflow?.name || endpointNameFromYamlPath(item.rel),
        item.rel,
      ));
    }
  }

  for (const item of snapshot.flowItems) {
    yield;
    for (const diagnostic of item.diagnostics) {
      diagnostics.push(irDiagnosticToBackend(
        diagnostic,
        item.workflow?.name || endpointNameFromFlowPath(item.rel),
        item.rel,
      ));
    }
  }

  for (const entry of snapshot.effectiveEntries) {
    yield;
    if (entry.shadowed) {
      diagnostics.push({
        severity: "warn",
        rule: "flow_shadows_legacy_yaml",
        endpoint: entry.name,
        file: entry.file,
        message: `Flow IR for '${entry.name}' shadows legacy YAML at ${entry.shadowed.file}. Runtime uses the .flow.ts file; edit the flow, not the shadowed YAML.`,
        fix_hint: `Prefer editing ${entry.file}. Remove or rename ${entry.shadowed.file} after migration is complete.`,
      });
    }

    const validation = validateWorkflowIR(entry.workflow, catalogOptions);
    for (const diagnostic of validation.diagnostics) {
      const severity = entry.source === "legacy-yaml" && diagnostic.severity === "error"
        ? "warn"
        : diagnostic.severity;
      diagnostics.push(irDiagnosticToBackend({ ...diagnostic, severity }, entry.name, entry.file));
    }

    const adapted = snapshot.adaptedByEntryFile.get(entry.file);
    for (const diagnostic of adapted?.diagnostics ?? []) {
      const severity = entry.source === "legacy-yaml" && diagnostic.severity === "error"
        ? "warn"
        : diagnostic.severity;
      diagnostics.push(irDiagnosticToBackend({ ...diagnostic, severity }, entry.name, entry.file));
    }

    const lintCtx = { file: entry.file, endpoint: entry.name };
    diagnostics.push(...lintWorkflowIr(entry.workflow, lintCtx).map((item) => workflowNodeLintToBackend(item, lintCtx)));

    if (adapted?.workflowCode) {
      if (snapshot.nodeTypes?.size) {
        const nodes = adapted.workflowCode.nodes;
        for (const node of Array.isArray(nodes) ? nodes : []) {
          const type = node.type || node.node_type;
          if (typeof type === "string" && !snapshot.nodeTypes.has(type)) {
            diagnostics.push({
              severity: "error", rule: "unknown_node_type", ...lintCtx,
              loc: `nodes.${node.id ?? "?"}`,
              message: `Unknown engine node_type '${type}' in step '${node.id ?? "?"}'.`,
              fix_hint: type === "db_query"
                ? "Use db.query({ sql: ... }) from @dypai-ai/flow; its engine node_type is dypai_database."
                : "Use a node_type from dypai/node-catalog.json or a typed Flow capability. Refresh the catalog with dypai_pull if it is stale.",
            });
          }
        }
      }
      diagnostics.push(
        ...lintAdaptedWorkflowNodes(adapted.workflowCode, lintCtx).map((item) => workflowNodeLintToBackend(item, lintCtx)),
        // Engine-support gate for SQL result contract v2 (DYP-400): an old engine degrades v2 silently.
        ...lintQueryContractEngineSupport(adapted.workflowCode as unknown as Record<string, unknown>, snapshot.catalog, lintCtx)
          .map((item) => workflowNodeLintToBackend(item, lintCtx)),
      );
    }

    // Carril A: declarative db steps vs the real schema. No-op without a snapshot.
    diagnostics.push(
      ...validateWorkflowDbSchema(entry.workflow, entry.name, entry.file, options.schemaSnapshot),
    );
    // Storage: dypai.storage steps vs the project's real buckets. No-op without a
    // snapshot. Catches "bucket not created" at push instead of a confusing
    // CORS/404 on the direct-to-R2 upload at runtime.
    diagnostics.push(
      ...validateWorkflowStorageBuckets(entry.workflow, entry.name, entry.file, options.bucketsSnapshot),
    );
    // Carril B: free-SQL queries the MCP will PREPARE against the live schema.
    sqlChecks.push(...collectWorkflowDbSqlChecks(entry.workflow, entry.name, entry.file));

    // Webhook verify: the engine resolves the credential for every mode
    // (engine PR #170). Still reject what can never verify (unknown mode,
    // missing credential, bad HMAC algorithm, basic_auth without username),
    // for flow AND legacy-YAML webhooks alike.
    diagnostics.push(
      ...validateWorkflowWebhookVerify(entry.workflow, entry.name, entry.file),
    );
  }

  diagnostics.push(...validateSnapshotAgentTools(snapshot));

  return { diagnostics, sqlChecks };
}

export function validateEffectiveBackendSnapshot(
  snapshot: EffectiveBackendSnapshot,
  options: { schemaSnapshot?: SchemaSnapshot | null; bucketsSnapshot?: BucketsSnapshot | null } = {},
): ValidateEffectiveResult {
  const steps = validateEffectiveBackendSnapshotSteps(snapshot, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Let HTTP health run between endpoint validations, including cached snapshots. */
export async function validateEffectiveBackendSnapshotWithIO(
  snapshot: EffectiveBackendSnapshot,
  options: { schemaSnapshot?: SchemaSnapshot | null; bucketsSnapshot?: BucketsSnapshot | null } = {},
): Promise<ValidateEffectiveResult> {
  const yieldToIO = createCompilerYield();
  const steps = validateEffectiveBackendSnapshotSteps(snapshot, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await yieldToIO();
  }
}

export async function validateEffectiveWorkflowSet(
  root: string,
  options: { schemaSnapshot?: SchemaSnapshot | null; bucketsSnapshot?: BucketsSnapshot | null } = {},
): Promise<ValidateEffectiveResult> {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  return validateEffectiveBackendSnapshotWithIO(snapshot, options);
}

export function workflowIrToWorkflowCodeForExecution(
  workflow: WorkflowIR,
  catalog: CapabilityCatalog | null = null,
): {
  ok: boolean;
  workflowCode?: Record<string, unknown>;
  diagnostics: BackendDiagnostic[];
} {
  const adapted = irToWorkflowCodeV2(workflow, catalogCompileOptions(catalog));
  return {
    ok: adapted.ok && Boolean(adapted.value),
    workflowCode: adapted.value ?? undefined,
    diagnostics: adapted.diagnostics.map((item: IRDiagnostic) => irDiagnosticToBackend(item, workflow.name)),
  };
}

function matchesEndpointName(entry: EffectiveWorkflowEntry, endpoint: string) {
  const normalizedEndpoint = normalizeEndpointName(endpoint);
  return entry.name === endpoint
    || normalizeEndpointName(entry.name) === normalizedEndpoint
    || endpointNameFromFlowPath(entry.file) === endpoint
    || normalizeEndpointName(endpointNameFromFlowPath(entry.file)) === normalizedEndpoint;
}

export async function findEffectiveWorkflowEntry(
  root: string,
  endpoint: string,
): Promise<EffectiveWorkflowEntry | null> {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  return snapshot.effectiveEntries.find((entry) => matchesEndpointName(entry, endpoint)) ?? null;
}

export async function resolveEffectiveEndpointOutcome(
  root: string,
  endpoint: string,
): Promise<ResolveEffectiveEndpointOutcome> {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  const found = snapshot.effectiveEntries.find((entry) => matchesEndpointName(entry, endpoint));
  if (!found) return { status: "not_found" };

  let workflowCode: Record<string, unknown> | undefined;
  let diagnostics: BackendDiagnostic[] = [];
  let ok = false;

  if (found.source === "flow") {
    const adapted = snapshot.adaptedByEntryFile.get(found.file);
    ok = Boolean(adapted?.ok && adapted.workflowCode);
    workflowCode = adapted?.workflowCode;
    diagnostics = (adapted?.diagnostics ?? []).map((item) => irDiagnosticToBackend(item, found.name, found.file));
  } else {
    const adapted = workflowIrToWorkflowCodeForExecution(found.workflow, snapshot.catalog);
    ok = adapted.ok && Boolean(adapted.workflowCode);
    workflowCode = adapted.workflowCode;
    diagnostics = adapted.diagnostics;
  }

  if (!ok || !workflowCode) {
    return {
      status: "adapt_failed",
      entry: found,
      diagnostics,
    };
  }

  return {
    status: "resolved",
    value: {
      ...found,
      workflowCode,
    },
  };
}

export async function resolveEffectiveEndpoint(
  root: string,
  endpoint: string,
): Promise<ResolvedEffectiveEndpoint | null> {
  const outcome = await resolveEffectiveEndpointOutcome(root, endpoint);
  return outcome.status === "resolved" ? outcome.value : null;
}

export async function buildEndpointPushPayload(
  root: string,
  endpoint: string,
): Promise<
  | { ok: true; row: EndpointPushPayload }
  | { ok: false; diagnostics: BackendDiagnostic[] }
> {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  const found = snapshot.effectiveEntries.find((entry) => matchesEndpointName(entry, endpoint));
  if (!found) {
    return {
      ok: false,
      diagnostics: [{
        severity: "error",
        rule: "effective_endpoint_not_found",
        endpoint,
        message: `No effective workflow found for endpoint '${endpoint}'.`,
        fix_hint: "Add dypai/flows/<name>.flow.ts or dypai/endpoints/<name>.yaml, then run dypai_validate.",
      }],
    };
  }

  return buildEndpointPushPayloadFromEntry(found, snapshot);
}

/** One snapshot → one bulk compile → many MCP/Core push payloads. */
export async function buildEffectivePushPayloads(
  root: string,
  _options: { force?: boolean } = {},
): Promise<EffectivePushPayloadsResult> {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  const flowEntries = snapshot.effectiveEntries.filter((entry) => entry.source === "flow");
  const payloads: EndpointPushPayload[] = [];
  const diagnostics: BackendDiagnostic[] = [];
  const failedEndpoints: string[] = [];
  const failedEndpointSet = new Set<string>();

  function addFailedEndpoint(endpoint: string) {
    if (failedEndpointSet.has(endpoint)) return;
    failedEndpointSet.add(endpoint);
    failedEndpoints.push(endpoint);
  }

  for (const item of snapshot.flowItems) {
    if (item.ok) continue;
    const endpoint = item.workflow?.name || endpointNameFromFlowPath(item.rel);
    addFailedEndpoint(endpoint);
    if (item.diagnostics.length) {
      diagnostics.push(...item.diagnostics.map((diagnostic) => irDiagnosticToBackend(diagnostic, endpoint, item.rel)));
    } else {
      diagnostics.push({
        severity: "error",
        rule: "flow_compile_failed",
        endpoint,
        file: item.rel,
        message: `Flow '${endpoint}' did not compile, so no backend draft payload was produced.`,
      });
    }
  }

  const automations: CompiledAutomationMetadata[] = [];

  for (const entry of flowEntries) {
    const compileMeta = snapshot.compileMetaByFile.get(entry.file);
    if (compileMeta?.automation) {
      const auto = compileMeta.automation;
      const triggerType = auto.trigger?.type === "webhook" ? "webhook" : "schedule";
      automations.push({
        name: auto.name,
        title: auto.title,
        description: auto.description,
        source_file: entry.file,
        trigger_type: triggerType,
        endpoint_name: auto.name,
        requirements: auto.requirements,
        notification_rules: auto.notifications,
        history: auto.history,
      });
    }

    const result = buildEndpointPushPayloadFromEntry(entry, snapshot);
    if (result.ok) {
      payloads.push(result.row);
      continue;
    }
    addFailedEndpoint(entry.name);
    diagnostics.push(...result.diagnostics);
  }

  const errorCount = diagnostics.filter((item) => item.severity === "error").length;
  return {
    ok: errorCount === 0 && failedEndpoints.length === 0,
    flowEndpointCount: snapshot.flowItems.length,
    payloads,
    automations,
    diagnostics,
    failedEndpoints,
  };
}

export async function listEffectiveEndpointNames(root: string): Promise<string[]> {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  return snapshot.effectiveEntries.map((entry) => entry.name);
}
