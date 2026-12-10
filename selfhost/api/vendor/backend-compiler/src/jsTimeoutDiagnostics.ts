import type { WorkflowNodeLintDiagnostic } from "./workflowNodeLint";
/** Static authoring ceiling, NOT the project's effective per-invocation budget. */
export function jsTimeoutDiagnostics(value: unknown, loc: string): WorkflowNodeLintDiagnostic[] {
  // null/undefined = "not set": the engine validator ignores both and runs with its default.
  if (value === undefined || value === null) return [];
  const dynamic = (typeof value === "string" && value.includes("${"))
    || (value && typeof value === "object" && "kind" in value && typeof value.kind === "string");
  if (dynamic) return [{ severity: "warn", rule: "javascript_timeout_dynamic", loc,
    message: "Dynamic timeout_ms cannot be verified statically. Runtime and project limits still apply.",
    fix_hint: "Prefer a literal integer from 100 to 30000 ms; inspect ctx.limits for effective execution limits." }];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > 30000) {
    return [{ severity: "error", rule: "javascript_timeout_invalid", loc,
      message: "javascript_code.timeout_ms must be an integer from 100 to 30000 ms. Larger values cannot extend the portable JS runtime ceiling.",
      fix_hint: "Use at most 30000; split longer work. Workflow timeout is a separate clock and the project may impose a lower limit." }];
  }
  return [];
}
