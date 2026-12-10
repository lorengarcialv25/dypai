// Storage bucket existence validation — mirrors validateDbSchema.ts.
//
// Cross-checks each dypai.storage step's STATIC bucket name against a snapshot
// of the project's real buckets, so the agent is told at PUSH time — not at
// runtime with a confusing downstream error (a missing bucket surfaced as a CORS
// failure on the direct-to-R2 upload) — that it reads/writes a bucket that has
// not been created.
//
// Dynamic bucket names (refs / expressions) are skipped: we never guess. Pure and
// deterministic — never opens a connection; the snapshot is passed in as data.

import type { WorkflowIR, WorkflowStepIR } from "@dypai-ai/workflow-core";
import type { BackendDiagnostic } from "./types";

export type BucketsSnapshot = {
  // "live" = read from the project's storage.buckets right now (ground truth →
  // findings are errors). "cache" = derived from repo config that can lag →
  // findings are downgraded to warnings so a stale list never blocks a valid flow.
  source: "live" | "cache";
  buckets: string[];
};

// Mirrors resolveStaticString in workflowNodeLint: a literal string, or a
// `{ kind: "literal", value: "<name>" }` RefIR. Anything else (a real ref /
// expression) returns null → not statically checkable, skip.
function resolveStaticBucket(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && (value as { kind?: unknown }).kind === "literal"
    && typeof (value as { value?: unknown }).value === "string"
  ) {
    return (value as { value: string }).value;
  }
  return null;
}

function locOf(step: WorkflowStepIR): string | undefined {
  const src = step.source;
  if (!src) return undefined;
  if (typeof src.line === "number") return `${src.file ?? ""}:${src.line}`;
  return src.stepId ? `step ${src.stepId}` : undefined;
}

/**
 * Validate every dypai.storage step's static bucket against the snapshot.
 * Returns [] when there is no snapshot or no buckets in it (the snapshot builder
 * passes null on failure; an empty list means "couldn't enumerate" and is skipped
 * to avoid false-blocking a valid push) — never throws, so it folds into the
 * existing diagnostics pipeline safely.
 */
export function validateWorkflowStorageBuckets(
  workflow: WorkflowIR,
  endpoint: string,
  file: string,
  snapshot: BucketsSnapshot | null | undefined,
): BackendDiagnostic[] {
  if (!snapshot || !Array.isArray(snapshot.buckets) || snapshot.buckets.length === 0) return [];
  const known = new Set(
    snapshot.buckets.map((b) => (typeof b === "string" ? b.trim().toLowerCase() : "")).filter(Boolean),
  );
  const severity: "error" | "warn" = snapshot.source === "live" ? "error" : "warn";
  const diagnostics: BackendDiagnostic[] = [];

  for (const step of workflow.steps) {
    if (step.node !== "dypai.storage") continue;
    const bucket = resolveStaticBucket(step.config.bucket);
    if (bucket === null) continue;          // dynamic bucket → can't check here
    const name = bucket.trim();
    if (!name) continue;                     // empty → handled by storage_missing_bucket
    if (known.has(name.toLowerCase())) continue;

    const loc = locOf(step);
    diagnostics.push({
      endpoint,
      file,
      ...(loc ? { loc } : {}),
      severity,
      rule: "storage_bucket_not_found",
      message: `storage step targets bucket '${name}', which has not been created in this project.`,
      fix_hint:
        `Create the bucket first (dypai_manage_storage create), or fix the bucket name. `
        + `Existing buckets: ${snapshot.buckets.join(", ") || "(none)"}.`,
    });
  }

  return diagnostics;
}
