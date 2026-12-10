/**
 * Pure flow-compilation primitives — NO cache, NO process pool, NO HTTP.
 *
 * Shared by:
 *  - flowCompiler.ts (the cached, flag-gated public entry), and
 *  - flowCompilerProcess.ts (the isolated child process).
 *
 * Importing ONLY @dypai-ai/* + node stdlib keeps this a leaf: the child can
 * import it without ever pulling in the process pool (which would recursively
 * spawn child processes).
 */
import { lintAdaptedWorkflowNodes } from "./workflowNodeLint";
import {
  flowDefinitionToIr,
  irToWorkflowCodeV2,
  type CapabilityCatalog,
  type IRDiagnostic,
  type WorkflowCodeV2,
  type WorkflowIR,
  validateWorkflowIR,
} from "@dypai-ai/workflow-core";
import { unknownFlowOptions, type AutomationDefinition, type FlowDefinition } from "@dypai-ai/flow";
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { compileBudgetFailure, FlowCompileTimeoutError, resolveCompileTimeoutMs, type CompilePhase } from "./compileBudget";

// Per-call nonce makes each temp filename unique (race-safe concurrent compiles)
// even when the content id collides; the file is unlinked after import.
let tempNonce = 0;

export { DEFAULT_COMPILE_TIMEOUT_MS } from "./compileBudget";

type WorkflowCoreFlowDefinition = Parameters<typeof flowDefinitionToIr>[0];

// Flow owns the authoring contract; workflow-core owns the runtime adapter.
// Their webhook unions can evolve independently between exact package releases,
// so keep the compatibility cast at this one validated adapter boundary instead
// of leaking workflow-core's duplicate FlowDefinition through compiler results.
function toWorkflowCoreDefinition(definition: FlowDefinition): WorkflowCoreFlowDefinition {
  return definition as unknown as WorkflowCoreFlowDefinition;
}

export type FlowCompileDiagnostic = {
  severity: "error" | "warn";
  rule: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  fixHint?: string;
  details?: { resource: "compile_wall_time"; limit_ms: number; phase: CompilePhase };
};

export type CompileFlowResult = {
  ok: boolean;
  definition?: FlowDefinition;
  automation?: AutomationDefinition;
  workflow?: WorkflowIR;
  workflowCode?: WorkflowCodeV2;
  diagnostics: FlowCompileDiagnostic[];
};

export type CompileFlowSourceOptions = {
  adapt?: boolean;
  capabilityCatalog?: CapabilityCatalog;
  timeoutMs?: number;
  /** Parent-owned task directory so timeout/crash cleanup can remove import temps. */
  tempDir?: string;
  /** Internal progress only; the supervisor's original deadline is never reset. */
  onPhase?: (phase: CompilePhase) => void;
};

/** Captured `_shared` dependency for immutable child-side bundling. */
export type CapturedFlowDependency = {
  relPath: string;
  content: string;
};

/**
 * Compiler process protocol. All fields are structured-clone-safe (plain data —
 * verified: catalog is JSON, FlowDefinition/WorkflowIR are function-free).
 *
 * protocol 1 (default): compile `rawSource` as-is (autocontained flows).
 * protocol 2: optionally Bun.build the captured closure first, then compile.
 */
export type CompileFlowRequest = {
  id: number;
  rawSource: string;
  diagFile: string;
  importBust: string;
  adapt: boolean;
  catalog: CapabilityCatalog | null;
  timeoutMs: number;
  protocol?: 1 | 2;
  needsBundle?: boolean;
  entryRelPath?: string;
  entrySource?: string;
  dependencies?: CapturedFlowDependency[];
  closureHash?: string;
  /** Created and always removed by the parent process, including child timeout/crash. */
  taskTempRoot?: string;
};

/**
 * Result is sent as a JSON STRING, not the object: the compiled IR embeds `ref`
 * builder objects with methods that structuredClone (which postMessage uses)
 * rejects. JSON is the right fidelity (the pipeline serializes the IR anyway).
 */
export type CompileFlowResponse = {
  id: number;
  resultJson: string;
};

export type CompileFlowProcessRequest =
  | { type: "compile"; request: CompileFlowRequest }
  | { type: "shutdown" };

export type CompileFlowProcessResponse =
  | { type: "ready" }
  | { type: "phase"; id: number; phase: CompilePhase }
  | ({ type: "result" } & CompileFlowResponse);

export function flowPackageEntryUrl(): string {
  return import.meta.resolve("@dypai-ai/flow");
}

/** Swap the bare `@dypai-ai/flow` specifier for the compiler's absolute package URL so the imported user file resolves it from outside its temp dir. */
export function rewriteFlowImports(raw: string): { rewritten: string; rewrote: boolean } {
  if (!raw.includes("@dypai-ai/flow")) return { rewritten: raw, rewrote: false };
  const flowEntry = flowPackageEntryUrl();
  return {
    rewritten: raw.replace(/from\s+["']@dypai-ai\/flow["']/g, `from "${flowEntry}"`),
    rewrote: true,
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Failed to compile flow file.";
}

function errorLocation(error: unknown): { line?: number; column?: number } {
  const withLocations = error as {
    position?: { line?: number; column?: number };
    loc?: { line?: number; column?: number };
  } | null;
  const location = withLocations?.position ?? withLocations?.loc;
  if (!location || typeof location !== "object") return {};
  return {
    ...(typeof location.line === "number" ? { line: location.line } : {}),
    ...(typeof location.column === "number" ? { column: location.column } : {}),
  };
}

function mapDiagnostic(item: IRDiagnostic, fallbackFile?: string): FlowCompileDiagnostic {
  return {
    severity: item.severity,
    rule: item.rule,
    message: item.message,
    fixHint: item.fixHint,
    file: item.location?.file ?? fallbackFile,
    ...(typeof item.location?.line === "number" ? { line: item.location.line } : {}),
    ...(typeof item.location?.column === "number" ? { column: item.location.column } : {}),
  };
}

// The Flow builder (@dypai-ai/flow `.timeout(seconds)`) records `timeoutSeconds`
// on the FlowDefinition at runtime, and the engine honors
// `workflow_code.timeout_seconds`. The published @dypai-ai/workflow-core types
// don't yet declare either field, so we read/write through this narrow view
// rather than bare structural casts — the intent (runtime contract not yet in
// the published types) is explicit, and flowTimeout.test.ts pins that
// `.timeout(300)` actually reaches `workflow_code.timeout_seconds`.
type FlowTimeoutCarrier = { timeoutSeconds?: unknown };
type WithTimeoutSeconds = WorkflowCodeV2 & { timeout_seconds: number };

function normalizeFlowTimeoutSeconds(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return Number.NaN;
  return Math.ceil(value);
}

function applyFlowRuntimeOptions(
  workflowCode: WorkflowCodeV2,
  definition: FlowDefinition,
): WorkflowCodeV2 {
  const timeoutSeconds = normalizeFlowTimeoutSeconds(
    (definition as FlowTimeoutCarrier).timeoutSeconds,
  );
  // null = no timeout set; NaN = invalid (already reported by compileFlowDefinition
  // before this runs). Either way, emit no timeout_seconds.
  if (timeoutSeconds === null || Number.isNaN(timeoutSeconds)) return workflowCode;

  // Cast to the explicit augmented type (not bare WorkflowCodeV2) so the extra
  // runtime field is named, not hidden. Assignable back to WorkflowCodeV2.
  return {
    ...workflowCode,
    timeout_seconds: timeoutSeconds,
  } as WithTimeoutSeconds;
}

const RAW_JS_INPUT_INTERPOLATION = /(?<!\\)\$\{input\.([a-zA-Z_][a-zA-Z0-9_]*)\}/g;
const SQL_TEMPLATE_LITERAL = /\b(?:sql|query)\s*:\s*`([\s\S]*?)`/g;

export function detectRawJsInputInterpolation(source: string, filePath: string): FlowCompileDiagnostic[] {
  const diagnostics: FlowCompileDiagnostic[] = [];
  for (const sqlMatch of source.matchAll(SQL_TEMPLATE_LITERAL)) {
    const sql = sqlMatch[1] ?? "";
    for (const match of sql.matchAll(RAW_JS_INPUT_INTERPOLATION)) {
      const field = match[1];
      if (!field) continue;
      diagnostics.push({
        severity: "error",
        rule: "flow_sql_raw_js_interpolation",
        message: `Flow SQL uses raw \${input.${field}} which TypeScript evaluates before compile.`,
        file: filePath,
        fixHint: `Use named params: WHERE ${field} = :${field}, params: { ${field}: ref.input("${field}") }.`,
      });
    }
  }
  return diagnostics;
}

// Flow helpers (storage.*, agent, code) copy only the options they know and
// record the rest on the step config. Report them as warnings, never errors:
// the step compiles exactly as before, so existing endpoints keep working.
export function unknownOptionDiagnostics(definition: FlowDefinition): FlowCompileDiagnostic[] {
  const diagnostics: FlowCompileDiagnostic[] = [];
  for (const step of definition.steps ?? []) {
    for (const item of unknownFlowOptions(step.config)) {
      const nested = item.option.includes(".") ? item.option.slice(0, item.option.lastIndexOf(".") + 1) : "";
      diagnostics.push({
        severity: "warn",
        rule: "flow_unknown_option",
        message: `${item.helper}() in step '${step.id}' ignores option '${item.option}': ${item.helper}() has no such option, so it has no effect.`,
        file: definition.source?.file,
        fixHint: item.suggestion
          ? `Use '${item.suggestion}' instead of '${item.option}'.`
          : `Remove '${item.option}'. Valid ${nested ? `${nested.slice(0, -1)} ` : ""}options: ${item.known.map((key) => `${nested}${key}`).join(", ")}.`,
      });
    }
  }
  return diagnostics;
}

export function isFlowDefinition(value: unknown): value is FlowDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as FlowDefinition;
  return typeof candidate.name === "string"
    && Array.isArray(candidate.steps)
    && candidate.input !== undefined
    && candidate.output !== undefined
    && candidate.returns !== undefined;
}

export function isAutomationDefinition(value: unknown): value is AutomationDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as AutomationDefinition;
  return candidate.kind === "automation"
    && typeof candidate.name === "string"
    && Array.isArray(candidate.requirements)
    && Array.isArray(candidate.notifications)
    && isFlowDefinition(candidate.flow);
}

function resolveCompiledDefinition(defaultExport: unknown): {
  definition: FlowDefinition;
  automation?: AutomationDefinition;
} | null {
  if (isAutomationDefinition(defaultExport)) {
    const flowDefinition = defaultExport.flow;
    return {
      definition: {
        ...flowDefinition,
        source: {
          kind: "flow-ts",
          file: defaultExport.source_file ?? flowDefinition.source?.file ?? "",
        },
      },
      automation: defaultExport,
    };
  }
  if (isFlowDefinition(defaultExport)) {
    return { definition: defaultExport };
  }
  return null;
}

export function compileFlowDefinition(
  definition: FlowDefinition,
  options: { adapt?: boolean; capabilityCatalog?: CapabilityCatalog } = {},
): CompileFlowResult {
  const diagnostics: FlowCompileDiagnostic[] = [];
  const timeoutSeconds = normalizeFlowTimeoutSeconds(
    (definition as FlowTimeoutCarrier).timeoutSeconds,
  );
  if (Number.isNaN(timeoutSeconds)) {
    diagnostics.push({
      severity: "error",
      rule: "flow_timeout_seconds_invalid",
      message: "Flow timeoutSeconds must be a positive number of seconds.",
      fixHint: "Use flow(...).timeout(seconds) with a positive number.",
      file: definition.source?.file,
    });
    return { ok: false, definition, diagnostics };
  }
  if (timeoutSeconds !== null && timeoutSeconds > 900) {
    diagnostics.push({
      severity: "error",
      rule: "flow_timeout_seconds_invalid",
      message: "Flow timeoutSeconds cannot exceed 900 seconds.",
      fixHint: "Use an async job/polling pattern for work that may take longer than 15 minutes.",
      file: definition.source?.file,
    });
    return { ok: false, definition, diagnostics };
  }
  diagnostics.push(...unknownOptionDiagnostics(definition));
  const compileContext = options.capabilityCatalog
    ? { capabilityCatalog: options.capabilityCatalog }
    : {};
  const workflow = flowDefinitionToIr(toWorkflowCoreDefinition(definition), compileContext);
  const validation = validateWorkflowIR(workflow, {
    capabilityCatalog: options.capabilityCatalog,
  });
  diagnostics.push(...validation.diagnostics.map((d) => mapDiagnostic(d)));

  if (!validation.ok) {
    return { ok: false, definition, workflow, diagnostics };
  }

  if (options.adapt === false) {
    return { ok: true, definition, workflow, diagnostics };
  }

  const adapted = irToWorkflowCodeV2(workflow, {
    capabilityCatalog: options.capabilityCatalog,
  });
  diagnostics.push(...adapted.diagnostics.map((d) => mapDiagnostic(d)));
  if (!adapted.ok || !adapted.value) {
    return { ok: false, definition, workflow, diagnostics };
  }

  const timeoutDiagnostics = lintAdaptedWorkflowNodes(adapted.value as unknown as Record<string, unknown>, { file: definition.source?.file || "flow" })
    .filter(d => d.rule.startsWith("javascript_timeout_"));
  diagnostics.push(...timeoutDiagnostics);
  if (timeoutDiagnostics.some(d => d.severity === "error")) return { ok: false, definition, workflow, diagnostics };

  return {
    ok: true,
    definition,
    workflow,
    workflowCode: applyFlowRuntimeOptions(adapted.value, definition),
    diagnostics,
  };
}

/**
 * Import the user module with a content-based cache-bust query so identical
 * content reuses the already-loaded ESM module (no registry leak), unlike the
 * previous `?flow-compile=<time>` which forced a fresh module every call.
 *
 * The timeout here only bounds the awaiting promise — it CANNOT abort
 * synchronous user code. Real runaway-code containment is the process pool's
 * job (SIGKILL of the isolated child). In-process is the fallback path.
 */
export async function importFlowModule(filePath: string, cacheBust: string, timeoutMs: number): Promise<unknown> {
  const url = `${pathToFileURL(filePath).href}?v=${cacheBust}`;
  const imported = Promise.resolve(import(url));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FlowCompileTimeoutError(timeoutMs, "module_evaluation")), timeoutMs);
    if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  });
  try {
    return await Promise.race([imported, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function writeRewrittenToTemp(
  rewritten: string,
  uniqueName: string,
  tempDir?: string,
): Promise<string> {
  // A parent-owned per-task dir lets the parent remove this file even when the
  // compiler child is killed before this function's finally block can run.
  const dir = tempDir ?? join(tmpdir(), "dypai-flow-src");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${uniqueName}.flow.ts`);
  await writeFile(path, rewritten);
  return path;
}

/**
 * Read-free core: rewrite → write temp → import → validate default export →
 * compile. `diagFile` is the stable (snapshot-relative) path put into
 * diagnostics so cached results never carry a random temp path.
 * `importBust` must be a COLLISION-RESISTANT content id (sha256-derived); it is
 * the ESM cache-bust so distinct content never aliases another module.
 */
export async function compileFlowSource(
  rawSource: string,
  diagFile: string,
  importBust: string,
  options: CompileFlowSourceOptions = {},
): Promise<CompileFlowResult> {
  // sha256-based content id + per-call nonce: unique filename (race-safe) while
  // the ?v= bust stays content-faithful and collision-resistant.
  const uniqueName = `${importBust}-${tempNonce++}`;
  let importPath: string | null = null;
  try {
    const timeoutMs = resolveCompileTimeoutMs(options.timeoutMs);
    const { rewritten } = rewriteFlowImports(rawSource);
    importPath = await writeRewrittenToTemp(rewritten, uniqueName, options.tempDir);
    options.onPhase?.("module_evaluation");
    const mod = await importFlowModule(importPath, uniqueName, timeoutMs) as { default?: unknown };
    const resolved = resolveCompiledDefinition(mod.default);
    if (!resolved) {
      return {
        ok: false,
        diagnostics: [{
          severity: "error",
          rule: "flow_invalid_default_export",
          message: isAutomationDefinition(mod.default)
            ? `Automation file '${diagFile}' has an invalid internal flow definition.`
            : `Flow file '${diagFile}' must default-export a FlowDefinition from flow(...).return(...) or an AutomationDefinition from automation(...).return(...).`,
          file: diagFile,
          fixHint: "Use export default flow(\"my-endpoint\").http(...).input(...).step(...).return(...) or export default automation(\"my-automation\").schedule(...).step(...).return(...).",
        }],
      };
    }

    const withSource: FlowDefinition = {
      ...resolved.definition,
      source: {
        kind: "flow-ts",
        file: resolved.definition.source?.file ?? diagFile,
      },
    };

    options.onPhase?.("adaptation");
    const compiled = compileFlowDefinition(withSource, {
      adapt: options.adapt,
      capabilityCatalog: options.capabilityCatalog,
    });

    return {
      ...compiled,
      automation: resolved.automation,
    };
  } catch (error) {
    const budgetFailure = compileBudgetFailure(error, diagFile);
    if (budgetFailure) return budgetFailure;
    const location = errorLocation(error);
    return {
      ok: false,
      diagnostics: [{
        severity: "error",
        rule: "flow_compile_failed",
        message: errorMessage(error),
        file: diagFile,
        ...location,
      }],
    };
  } finally {
    if (importPath) {
      // Best-effort cleanup — the file is only needed for the single import().
      await unlink(importPath).catch(() => {});
    }
  }
}

export function compileFlowDefinitionToIr(definition: FlowDefinition): WorkflowIR {
  return flowDefinitionToIr(toWorkflowCoreDefinition(definition));
}
