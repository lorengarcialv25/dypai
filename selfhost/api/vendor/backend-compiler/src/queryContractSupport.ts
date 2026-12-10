import type { CapabilityCatalog } from "@dypai-ai/workflow-core";
import type { WorkflowNodeLintContext, WorkflowNodeLintDiagnostic } from "./workflowNodeLint";

/**
 * An engine that predates the v2 SQL result contract strips
 * `result_contract_version` and answers with legacy arrays while the compiled
 * response already omits `[0]`: silent corruption, not an error (DYP-400).
 * The engine advertises support in its capability catalog
 * (`dypai.db.query` input_schema.resultContractVersion); a workspace whose
 * pulled catalog lacks it must not push v2 until the engine is upgraded and
 * `dypai_pull` refreshed the catalog.
 *
 * Only v2 is gated. An explicit `resultContractVersion: 1` is the legacy
 * contract spelled out: an old engine ignoring it changes nothing, so it must
 * keep compiling and republishing against any catalog (review 6-sep).
 * Without a catalog the check cannot run and v2 is refused as well: the
 * failure it guards against is silent, so "unknown" is not allowed to deploy.
 */
export function declaresQueryResultContractV2(parameters: Record<string, unknown> | undefined): boolean {
  return Number(parameters?.result_contract_version) >= 2;
}
export function engineSupportsQueryResultContractV2(catalog: CapabilityCatalog | null | undefined): boolean | null {
  if (!catalog || !Array.isArray(catalog.groups)) return null;
  const group = catalog.groups.find((item) => item?.id === "dypai.db");
  const operation = group?.operations?.find((item) => item?.operation === "query");
  if (!operation) return null;
  const properties = (operation.input_schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return Boolean(properties && Object.prototype.hasOwnProperty.call(properties, "resultContractVersion"));
}

export function lintQueryContractEngineSupport(
  workflowCode: Record<string, unknown>,
  catalog: CapabilityCatalog | null | undefined,
  ctx: WorkflowNodeLintContext,
): WorkflowNodeLintDiagnostic[] {
  const nodes = Array.isArray(workflowCode?.nodes) ? (workflowCode.nodes as Array<Record<string, unknown>>) : [];
  const versioned = nodes.filter((node) => {
    if (!node || node.node_type !== "dypai_database") return false;
    return declaresQueryResultContractV2((node.parameters ?? {}) as Record<string, unknown>);
  });
  if (versioned.length === 0) return [];
  const supported = engineSupportsQueryResultContractV2(catalog);
  if (supported === true) return [];
  return versioned.map((node) => ({
    severity: "error",
    rule: supported === false ? "db_result_contract_unsupported_by_engine" : "db_result_contract_engine_support_unknown",
    loc: `workflow.nodes[${String(node.id ?? "")}].result_contract_version`,
    message: supported === false
      ? "This project's engine catalog does not advertise the SQL result contract v2; an older engine would ignore it and return legacy arrays silently."
      : "No capability catalog in this workspace: engine support for the SQL result contract v2 cannot be verified, and an unsupported engine would degrade it silently, so v2 is not pushed.",
    fix_hint: supported === false
      ? "Upgrade the project's engine, run dypai_pull to refresh dypai/capability-catalog.json, then push again. Or remove resultContractVersion to keep the legacy contract."
      : "Run dypai_pull to materialize dypai/capability-catalog.json, then push again. Or remove resultContractVersion to keep the legacy contract.",
  }));
}
