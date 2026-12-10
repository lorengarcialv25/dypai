/**
 * Public flow-compile entry: content-addressed result cache + sandbox flag.
 *
 *  - Cache HIT  → returns the cached CompileFlowResult, no import, no child.
 *  - Cache MISS → DYPAI_FLOW_SANDBOX on (default): compile in a killable child
 *                 process pool; off: compile in-process (fallback). Both
 *                 produce the same result shape and sit below the cache.
 *
 * Shared-module identity (closure hash) is resolved on the main thread for
 * cache keys. On miss, the captured closure is sent to the child process which
 * Bun.build-bundles + imports under a single killable timeout.
 *
 * Pure compile primitives live in ./flowCompileCore (shared with the child).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectRawJsInputInterpolation,
  errorMessage,
  type CompileFlowResult,
  type FlowCompileDiagnostic,
} from "./flowCompileCore";
import { runFlowCompilePipeline } from "./flowCompilePipeline";
import {
  flowCacheKey,
  getCachedFlowResult,
  normalizeFlowSource,
  setCachedFlowResult,
} from "./flowResultCache";
import {
  inferProjectRoot,
  isTransientCompileFailure,
  resolveFlowImportGraph,
} from "./flowSharedModules";
import { compileBudgetFailure, resolveCompileTimeoutMs } from "./compileBudget";

export type { CompileFlowResult, FlowCompileDiagnostic } from "./flowCompileCore";
export {
  compileFlowDefinition,
  compileFlowDefinitionToIr,
  isAutomationDefinition,
  rewriteFlowImports,
  DEFAULT_COMPILE_TIMEOUT_MS,
} from "./flowCompileCore";

export type CompileFlowFileOptions = {
  timeoutMs?: number;
  adapt?: boolean;
  capabilityCatalog?: import("@dypai-ai/workflow-core").CapabilityCatalog;
  /** Catalog content hash — folded into the cache key so a catalog change invalidates cached results. */
  catalogHash?: string | null;
  /** Stable (snapshot-relative) path used in diagnostics — avoids leaking the random temp path into cached results. */
  relPath?: string;
  /** Materialized project root (snapshot temp dir). Required for relative _shared imports. */
  projectRoot?: string | null;
};

export type CompileFlowFileResult = CompileFlowResult & {
  /** sha256(entry[+shared deps]).slice(0,16) — used as push source_hash. */
  sourceHash?: string;
  /**
   * Snapshot-relative source closure (entry + transitive `flows/_shared` deps).
   * Lateral metadata for MCP partial-push checkpoints — not part of engine IR.
   */
  sourceFiles?: string[];
};

function sourceFilesFromGraph(graph: {
  entryRelPath: string;
  dependencies: Array<{ relPath: string }>;
}): string[] {
  const entry = graph.entryRelPath;
  const deps = graph.dependencies
    .map((dep) => dep.relPath)
    .filter((relPath) => relPath !== entry)
    .sort((a, b) => a.localeCompare(b));
  return [entry, ...deps];
}

/** DYPAI_FLOW_SANDBOX (default ON): run the user import in a killable process pool. OFF = in-process fallback. */
export function sandboxEnabled(): boolean {
  const raw = (process.env.DYPAI_FLOW_SANDBOX ?? "on").trim().toLowerCase();
  return raw !== "off" && raw !== "0" && raw !== "false" && raw !== "no";
}

export async function compileFlowFile(
  filePath: string,
  options: CompileFlowFileOptions = {},
): Promise<CompileFlowFileResult> {
  const diagFile = options.relPath ?? filePath;
  let timeoutMs: number;
  try {
    timeoutMs = resolveCompileTimeoutMs(options.timeoutMs);
  } catch (error) {
    const failure = compileBudgetFailure(error, diagFile);
    if (failure) return failure;
    throw error;
  }
  const adapt = options.adapt !== false;
  const catalogHash = options.catalogHash ?? null;
  const projectRoot = options.projectRoot ?? inferProjectRoot(filePath, options.relPath);

  let rawSource: string;
  try {
    rawSource = await readFile(filePath, "utf-8");
  } catch (error) {
    // Transient FS error — do NOT cache.
    return {
      ok: false,
      diagnostics: [{ severity: "error", rule: "flow_compile_failed", message: errorMessage(error), file: diagFile }],
    };
  }

  const graph = await resolveFlowImportGraph({
    entryRelPath: diagFile,
    entrySource: rawSource,
    projectRoot,
  });
  if (!graph.ok) {
    return { ok: false, diagnostics: graph.diagnostics };
  }

  const sourceFiles = sourceFilesFromGraph(graph);

  // Cache identity is the full closure (entry + transitive _shared deps).
  const identitySource = normalizeFlowSource(graph.closureIdentity);
  const key = flowCacheKey(identitySource, { adapt, catalogHash, diagFile });
  const cached = getCachedFlowResult(key);
  if (cached) return { ...cached, sourceHash: graph.closureHash, sourceFiles };

  // Cheap, pure, pre-import lint on the entry source (not the bundle).
  const rawInterpolationDiagnostics = detectRawJsInputInterpolation(rawSource, diagFile);
  if (rawInterpolationDiagnostics.length) {
    const result: CompileFlowResult = { ok: false, diagnostics: rawInterpolationDiagnostics };
    setCachedFlowResult(key, result);
    return { ...result, sourceHash: graph.closureHash, sourceFiles };
  }

  const importBust = key.slice(0, 16);
  // The parent owns this directory. Its finally runs after a normal response,
  // timeout, overload or child crash, so process termination cannot leak up to
  // MAX_BUNDLE_BYTES per failed task in the pod's /tmp emptyDir.
  const taskTempRoot = await mkdtemp(join(tmpdir(), "dypai-flow-task-"));
  const pipelineRequest = {
    rawSource,
    diagFile,
    importBust,
    protocol: 2 as const,
    needsBundle: graph.needsBundle,
    entryRelPath: graph.entryRelPath,
    entrySource: graph.entrySource,
    dependencies: graph.dependencies,
    closureHash: graph.closureHash,
    taskTempRoot,
  };

  let result: CompileFlowResult;
  try {
    if (sandboxEnabled()) {
      const { compileFlowViaPool } = await import("./flowWorkerPool");
      result = await compileFlowViaPool(rawSource, diagFile, importBust, {
        adapt,
        capabilityCatalog: options.capabilityCatalog,
        timeoutMs,
        ...pipelineRequest,
      });
    } else {
      result = await runFlowCompilePipeline(pipelineRequest, {
        adapt,
        capabilityCatalog: options.capabilityCatalog,
        timeoutMs,
      });
    }
  } finally {
    await rm(taskTempRoot, { recursive: true, force: true }).catch(() => {});
  }

  if (!isTransientCompileFailure(result.diagnostics)) {
    setCachedFlowResult(key, result);
  }
  return { ...result, sourceHash: graph.closureHash, sourceFiles };
}
