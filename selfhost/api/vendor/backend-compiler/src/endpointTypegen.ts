import {
  buildEndpointArtifacts,
  parseEndpointFromEffectiveContract,
} from "./endpointTypegenCore";
import {
  compileEffectiveBackendSnapshot,
  validateEffectiveBackendSnapshotWithIO,
  workflowToEffectiveContract,
} from "./effectiveWorkflows";

export async function generateEndpointTypesFromRoot(root: string) {
  const snapshot = await compileEffectiveBackendSnapshot(root);
  const contracts = snapshot.effectiveEntries.map(workflowToEffectiveContract);
  const validation = await validateEffectiveBackendSnapshotWithIO(snapshot);
  const endpoints = contracts.map((contract) => parseEndpointFromEffectiveContract({
    name: contract.name,
    file: contract.file,
    method: contract.method,
    input: contract.input,
    output: contract.output,
    auth_mode: contract.auth_mode,
    trigger_type: contract.trigger_type,
  }));
  const diagnostics = validation.diagnostics || [];
  const { typesContent, contractJsonContent } = buildEndpointArtifacts(endpoints, { diagnostics });
  const errorCount = diagnostics.filter((item) => item.severity === "error").length;
  const warningCount = diagnostics.filter((item) => item.severity === "warn").length;
  return {
    ok: true as const,
    endpointCount: endpoints.length,
    typesContent,
    contractJsonContent,
    endpoints: endpoints.map((item) => item.name).sort((a, b) => a.localeCompare(b)),
    diagnostics,
    diagnosticCount: diagnostics.length,
    errorCount,
    warningCount,
    source: "live-compile" as const,
  };
}

export async function generateEndpointTypesFromSnapshot(files: import("./types").SnapshotFile[]) {
  const { withMaterializedSnapshot } = await import("./snapshot");
  return withMaterializedSnapshot(files, async (root) => generateEndpointTypesFromRoot(root));
}
