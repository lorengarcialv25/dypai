import type { CompileFlowResult, FlowCompileDiagnostic } from "./flowCompileCore";

export const DEFAULT_COMPILE_TIMEOUT_MS = 5_000;
// Operator configuration, not a customer-selected execution timeout. Keep a
// finite ceiling so invalid config cannot disable containment or overflow timers.
export const MAX_COMPILE_TIMEOUT_MS = 60_000;
export type CompilePhase = "dispatch" | "bundle" | "module_evaluation" | "adaptation" | "serialization";

export class CompileBudgetConfigError extends Error {
  constructor() {
    super(`Flow compile timeout must be an integer between 1 and ${MAX_COMPILE_TIMEOUT_MS}ms (timeoutMs or DYPAI_FLOW_COMPILE_TIMEOUT_MS).`);
  }
}

export function resolveCompileTimeoutMs(explicit?: number): number {
  const raw = explicit ?? process.env.DYPAI_FLOW_COMPILE_TIMEOUT_MS ?? DEFAULT_COMPILE_TIMEOUT_MS;
  const value = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_COMPILE_TIMEOUT_MS) {
    throw new CompileBudgetConfigError();
  }
  return value;
}

export class FlowCompileTimeoutError extends Error {
  constructor(readonly limitMs: number, readonly phase: CompilePhase) {
    super(`Flow compile exceeded ${limitMs}ms; last observed phase: ${phase}.`);
  }
}

export function compileBudgetFailure(error: unknown, file: string): CompileFlowResult | undefined {
  let diagnostic: FlowCompileDiagnostic;
  if (error instanceof CompileBudgetConfigError) {
    diagnostic = { severity: "error", rule: "flow_compile_invalid_timeout", message: error.message, file };
  } else if (error instanceof FlowCompileTimeoutError) {
    diagnostic = {
      severity: "error", rule: "flow_compile_timeout", message: error.message, file,
      details: { resource: "compile_wall_time", limit_ms: error.limitMs, phase: error.phase },
      fixHint: "Compilation time is separate from endpoint/node execution time. Inspect the reported phase and compiler load; a timeout alone does not prove an infinite loop.",
    };
  } else return undefined;
  return { ok: false, diagnostics: [diagnostic] };
}
