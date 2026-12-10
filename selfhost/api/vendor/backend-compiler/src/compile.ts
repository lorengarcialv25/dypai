/**
 * Backend compiler request router.
 *
 * Convex-style model: one snapshot → one bulk compile → many payloads.
 * Repo output is `endpoints.gen.ts`; runtime artifact is `workflow_code` in draft/live.
 */
import {
  buildEffectivePushPayloads,
  buildEffectiveWorkflowSet,
  resolveEffectiveEndpointOutcome,
  validateEffectiveWorkflowSet,
} from "./effectiveWorkflows";
import type { EndpointPushPayload } from "./effectiveWorkflows";
import { compileBackendProject } from "./compiledArtifacts";
import { generateEndpointTypesFromRoot } from "./endpointTypegen";
import { filterSnapshotFiles, withMaterializedSnapshot } from "./snapshot";
import type { BackendDiagnostic, SnapshotFile } from "./types";
import type { SchemaSnapshot } from "./validateDbSchema";
import type { BucketsSnapshot } from "./validateStorageBuckets";
import {
  COMPUTE_ARTIFACT_COMPILER_VERSION,
  computeCapabilityGrantsFromPolicy,
  loadComputeCapabilityGrants,
  prepareComputePushPayloadsForPublish,
  type PrepareComputePushPayloadsResult,
} from "./computePushArtifacts";

const VALIDATION_COMPUTE_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Validation must enforce the same zero-legacy-node contract as Studio/Core.
 * Compute preparation intentionally reports undeclared capabilities as a warn
 * so lower-level callers can still inspect a mixed plan. Production cannot
 * publish that mixed plan, though, so dypai_validate must promote every legacy
 * node to a blocking diagnostic before the agent moves on to frontend work.
 */
function computePublicationDiagnostics(
  prepared: PrepareComputePushPayloadsResult,
): BackendDiagnostic[] {
  const legacyKeys = new Set(
    prepared.nodePlan
      .filter((item) => item.status === "legacy")
      .map((item) => `${item.endpointName}/${item.nodeId}`),
  );
  const explainedLegacyKeys = new Set<string>();
  const diagnostics = prepared.diagnostics.map((item) => {
    const key = `${item.endpoint || ""}/${item.loc || ""}`;
    if (item.rule !== "compute_artifact_not_prepared" || !legacyKeys.has(key)) {
      return item;
    }
    explainedLegacyKeys.add(key);
    return {
      ...item,
      severity: "error" as const,
      fix_hint:
        "Use a native Flow node for ordinary I/O/CRUD, or declare the exact compute.capabilities in the same code() call. Production cannot publish a legacy JavaScript node.",
    };
  });

  for (const item of prepared.nodePlan) {
    if (item.status !== "legacy") continue;
    const key = `${item.endpointName}/${item.nodeId}`;
    if (explainedLegacyKeys.has(key)) continue;
    diagnostics.push({
      severity: "error",
      rule: "compute_artifact_not_prepared",
      endpoint: item.endpointName,
      loc: item.nodeId,
      message:
        `Compute skipped for javascript_code '${item.nodeId}': ${item.reason || "not prepared"}. `
        + "Production cannot publish a legacy JavaScript node.",
      fix_hint:
        "Use a native Flow node for ordinary I/O/CRUD, or remove compute.enabled:false and declare the exact compute.capabilities in the same code() call.",
    });
  }
  return diagnostics;
}

export type CompilerRequest = {
  command:
    | "validate"
    | "list"
    | "resolve"
    | "push-payload"
    | "push-payloads"
    | "prepare-compute"
    | "generate-types"
    | "compile";
  files?: SnapshotFile[];
  payloads?: unknown[];
  compute_policy?: unknown;
  endpoint?: string;
  force?: boolean;
  // Optional live schema snapshot, fetched by the caller (MCP/Studio) from the
  // project's information_schema and passed as data. The compiler stays pure and
  // never opens a DB connection. Absent → schema-aware validation is skipped.
  schema_context?: SchemaSnapshot | null;
  // Optional live buckets snapshot (the project's storage.buckets), passed the
  // same way. Absent → storage-bucket validation is skipped.
  buckets_context?: BucketsSnapshot | null;
  compute?: {
    enabled: true;
    project_id: string;
  };
};

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function withoutComputeReferences(value: Record<string, unknown>): Record<string, unknown> {
  const workflow = structuredClone(value);
  if (Array.isArray(workflow.nodes)) {
    for (const rawNode of workflow.nodes) {
      const node = asObject(rawNode);
      const parameters = asObject(node.parameters);
      if (Object.prototype.hasOwnProperty.call(parameters, "compute_artifact")) {
        delete parameters.compute_artifact;
        node.parameters = parameters;
      }
    }
  }
  const metadata = asObject(workflow.metadata);
  if (Object.prototype.hasOwnProperty.call(metadata, "compute_artifacts")) {
    delete metadata.compute_artifacts;
    workflow.metadata = metadata;
  }
  return workflow;
}

function normalizeComputePayloads(input: unknown): EndpointPushPayload[] {
  if (!Array.isArray(input) || input.length > 5_000) {
    throw new Error("payloads must be an array with at most 5000 entries");
  }
  const names = new Set<string>();
  return input.map((value, index) => {
    const row = asObject(value);
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const workflowCode = withoutComputeReferences(asObject(row.workflow_code));
    if (!name || !Object.keys(workflowCode).length) {
      throw new Error(`payloads[${index}] requires name and workflow_code`);
    }
    if (names.has(name)) throw new Error(`duplicate Compute payload name: ${name}`);
    names.add(name);
    const workflowSource = asObject(row.workflow_source);
    return {
      ...row,
      name,
      method: typeof row.method === "string" ? row.method : "POST",
      allowed_roles: Array.isArray(row.allowed_roles) ? row.allowed_roles.map(String) : [],
      is_tool: row.is_tool === true,
      workflow: asObject(row.workflow) as EndpointPushPayload["workflow"],
      workflow_code: workflowCode,
      workflow_source: {
        kind: typeof workflowSource.kind === "string" ? workflowSource.kind : "template-bake",
        file: typeof workflowSource.file === "string"
          ? workflowSource.file
          : `template://endpoints/${encodeURIComponent(name)}`,
      },
      workflow_registry_versions: asObject(row.workflow_registry_versions),
      execution_config: asObject(row.execution_config),
      content_hash: typeof row.content_hash === "string" ? row.content_hash : "",
    } as EndpointPushPayload;
  });
}

export async function runCompilerRequest(body: CompilerRequest) {
  if (body.command === "prepare-compute") {
    const projectId = body.compute?.enabled === true
      ? String(body.compute.project_id || "").trim()
      : "";
    if (!projectId) {
      return { ok: false, error: "compute.enabled=true and compute.project_id are required" };
    }
    try {
      const payloads = normalizeComputePayloads(body.payloads);
      const capabilityGrants = body.compute_policy == null
        ? {}
        : computeCapabilityGrantsFromPolicy(body.compute_policy);
      const prepared = await prepareComputePushPayloadsForPublish(payloads, { projectId, capabilityGrants });
      return {
        ok: prepared.ok,
        payloads: prepared.payloads,
        diagnostics: prepared.diagnostics,
        computeArtifacts: prepared.artifacts,
        computeSummary: {
          artifacts: prepared.artifacts.length,
          skippedNodes: prepared.skippedNodes,
        },
        computeNodePlan: prepared.nodePlan,
        computeCompilerVersion: COMPUTE_ARTIFACT_COMPILER_VERSION,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const filtered = filterSnapshotFiles(body.files || []);
  if (!filtered.ok) {
    return { ok: false, error: filtered.error, rejected: filtered.rejected };
  }

  return withMaterializedSnapshot(filtered.files, async (root) => {
    switch (body.command) {
      case "validate": {
        const { diagnostics, sqlChecks } = await validateEffectiveWorkflowSet(root, {
          schemaSnapshot: body.schema_context ?? null,
          bucketsSnapshot: body.buckets_context ?? null,
        });
        const push = await buildEffectivePushPayloads(root, { force: body.force === true });
        const capabilityGrants = await loadComputeCapabilityGrants(root);
        const prepared = await prepareComputePushPayloadsForPublish(push.payloads, {
          projectId: VALIDATION_COMPUTE_PROJECT_ID,
          capabilityGrants,
        });
        const computeDiagnostics = computePublicationDiagnostics(prepared);
        return {
          ok: true,
          diagnostics: [...diagnostics, ...computeDiagnostics],
          sql_checks: sqlChecks,
          computeSummary: {
            artifacts: prepared.artifacts.length,
            skippedNodes: prepared.skippedNodes,
          },
          computeNodePlan: prepared.nodePlan,
          rejected: filtered.rejected,
        };
      }
      case "list": {
        const set = await buildEffectiveWorkflowSet(root);
        return {
          ok: true,
          entries: set.map((entry) => ({
            name: entry.name,
            source: entry.source,
            file: entry.file,
            shadowed: entry.shadowed,
          })),
          rejected: filtered.rejected,
        };
      }
      case "resolve": {
        const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
        if (!endpoint) return { ok: false, error: "endpoint is required for resolve" };
        const outcome = await resolveEffectiveEndpointOutcome(root, endpoint);
        if (outcome.status === "not_found") {
          return { ok: true, status: "not_found", rejected: filtered.rejected };
        }
        if (outcome.status === "adapt_failed") {
          return {
            ok: true,
            status: "adapt_failed",
            entry: {
              name: outcome.entry.name,
              source: outcome.entry.source,
              file: outcome.entry.file,
            },
            diagnostics: outcome.diagnostics,
            rejected: filtered.rejected,
          };
        }
        return {
          ok: true,
          status: "resolved",
          entry: {
            name: outcome.value.name,
            source: outcome.value.source,
            file: outcome.value.file,
          },
          workflowCode: outcome.value.workflowCode,
          rejected: filtered.rejected,
        };
      }
      case "push-payload": {
        const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
        if (!endpoint) return { ok: false, error: "endpoint is required for push-payload" };
        const { buildEndpointPushPayload } = await import("./effectiveWorkflows");
        const result = await buildEndpointPushPayload(root, endpoint);
        if (!result.ok) {
          return { ok: true, status: "error", diagnostics: result.diagnostics, rejected: filtered.rejected };
        }
        return { ok: true, status: "ok", row: result.row, rejected: filtered.rejected };
      }
      case "push-payloads": {
        const result = await buildEffectivePushPayloads(root, { force: body.force === true });
        if (body.compute?.enabled === true) {
          const capabilityGrants = await loadComputeCapabilityGrants(root);
          const prepared = await prepareComputePushPayloadsForPublish(result.payloads, {
            projectId: body.compute.project_id,
            capabilityGrants,
          });
          return {
            ...result,
            ok: result.ok && prepared.ok,
            payloads: prepared.payloads,
            diagnostics: [...result.diagnostics, ...prepared.diagnostics],
            computeArtifacts: prepared.artifacts,
            computeSummary: {
              artifacts: prepared.artifacts.length,
              skippedNodes: prepared.skippedNodes,
            },
            computeNodePlan: prepared.nodePlan,
            computeCompilerVersion: COMPUTE_ARTIFACT_COMPILER_VERSION,
            rejected: filtered.rejected,
          };
        }
        return { ...result, rejected: filtered.rejected };
      }
      case "compile": {
        const result = await compileBackendProject(root, {
          force: body.force === true,
          writeArtifacts: false,
          endpoint: typeof body.endpoint === "string" ? body.endpoint.trim() || undefined : undefined,
        });
        return {
          ok: result.ok,
          manifest: result.manifest,
          recompiled: result.recompiled,
          reused: result.reused,
          failed: result.failed,
          artifactCount: result.artifacts.length,
          rejected: filtered.rejected,
        };
      }
      case "generate-types": {
        const result = await generateEndpointTypesFromRoot(root);
        return { ...result, rejected: filtered.rejected };
      }
      default:
        return { ok: false, error: `Unknown command '${body.command || ""}'` };
    }
  });
}

export {
  filterSnapshotFiles,
  isAllowlistedSnapshotPath,
  normalizeSnapshotPath,
} from "./snapshot";

export {
  buildEffectivePushPayloads,
  buildEffectiveWorkflowSet,
  compileEffectiveBackendSnapshot,
  validateEffectiveWorkflowSet,
  BACKEND_COMPILER_VERSION,
} from "./effectiveWorkflows";

export { compileBackendProject } from "./compiledArtifacts";
