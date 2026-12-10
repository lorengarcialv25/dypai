/**
 * @internal
 * Optional debug/future disk artifact helpers.
 * Not used by validate/typegen/push/resolve hot paths.
 * Runtime artifacts live in the control plane as workflow_code.
 */
import {
  BACKEND_COMPILER_VERSION,
  buildEndpointPushPayloadFromEntry,
  compileEffectiveBackendSnapshot,
  workflowToEffectiveContract,
  type EffectiveBackendSnapshot,
  type EffectiveWorkflowEntry,
  type EndpointPushPayload,
} from "./effectiveWorkflows";
import {
  artifactPathForEndpoint,
  collectCompiledEndpointNames,
  isCompiledCacheGloballyValid,
  readCompiledArtifact,
  readCompiledManifest,
  removeCompiledArtifact,
  writeCompiledArtifact,
  writeCompiledManifest,
  type CompiledBackendManifest,
  type CompiledEndpointArtifact,
  type CompiledManifestEntry,
  COMPILED_ENDPOINT_KIND,
  COMPILED_MANIFEST_KIND,
} from "./compiledIO";

export type CompileBackendProjectOptions = {
  force?: boolean;
  writeArtifacts?: boolean;
  endpoint?: string;
};

export type CompileBackendProjectResult = {
  ok: boolean;
  manifest: CompiledBackendManifest;
  artifacts: CompiledEndpointArtifact[];
  recompiled: string[];
  reused: string[];
  failed: string[];
  snapshot: EffectiveBackendSnapshot;
};

function buildArtifact(
  entry: EffectiveWorkflowEntry,
  row: EndpointPushPayload,
  catalogHash: string | null,
): CompiledEndpointArtifact {
  return {
    kind: COMPILED_ENDPOINT_KIND,
    name: entry.name,
    contract: workflowToEffectiveContract(entry),
    pushPayload: row,
    provenance: {
      source_path: row.workflow_source.file,
      source_hash: row.source_hash ?? "",
      workflow_hash: row.workflow_hash ?? "",
      artifact_hash: row.content_hash,
      compiler_version: row.compiler_version ?? BACKEND_COMPILER_VERSION,
      catalog_hash: catalogHash,
      content_hash: row.content_hash,
      generated_at: new Date().toISOString(),
    },
  };
}

export async function compileBackendProject(
  root: string,
  options: CompileBackendProjectOptions = {},
): Promise<CompileBackendProjectResult> {
  // P0: in-memory bulk compile only. Disk artifacts are opt-in (debug/future), not repo output.
  const writeArtifacts = options.writeArtifacts === true;
  const existingManifest = writeArtifacts && options.endpoint
    ? await readCompiledManifest(root)
    : null;
  const snapshot = await compileEffectiveBackendSnapshot(root, {
    endpointFilter: options.endpoint,
  });

  const catalogHash = snapshot.catalogHash;
  const flowEntries = snapshot.effectiveEntries.filter((entry) => {
    if (entry.source !== "flow") return false;
    if (options.endpoint && entry.name !== options.endpoint) return false;
    return true;
  });

  const artifacts: CompiledEndpointArtifact[] = [];
  const recompiled: string[] = [];
  const reused: string[] = [];
  const failed: string[] = [];
  const manifestEndpoints: Record<string, CompiledManifestEntry> = {};

  for (const entry of flowEntries) {
    const cached = snapshot.reusedPushPayloads.get(entry.name);
    const payloadResult = cached
      ? { ok: true as const, row: cached }
      : buildEndpointPushPayloadFromEntry(entry, snapshot);

    if (!payloadResult.ok) {
      failed.push(entry.name);
      manifestEndpoints[entry.name] = {
        name: entry.name,
        source_path: entry.file,
        source_hash: snapshot.compileMetaByFile.get(entry.file)?.sourceHash ?? "",
        workflow_hash: "",
        artifact_hash: "",
        artifact_path: artifactPathForEndpoint(entry.name),
        status: "failed",
      };
      continue;
    }

    if (cached) reused.push(entry.name);
    else recompiled.push(entry.name);

    const artifact = buildArtifact(entry, payloadResult.row, catalogHash);
    artifacts.push(artifact);
    manifestEndpoints[entry.name] = {
      name: entry.name,
      source_path: entry.file,
      source_hash: artifact.provenance.source_hash,
      workflow_hash: artifact.provenance.workflow_hash,
      artifact_hash: artifact.provenance.artifact_hash,
      artifact_path: artifactPathForEndpoint(entry.name),
      status: "fresh",
    };

    if (writeArtifacts) {
      await writeCompiledArtifact(root, artifact);
    }
  }

  if (writeArtifacts && !options.endpoint) {
    const staleNames = await collectCompiledEndpointNames(root);
    for (const staleName of staleNames) {
      if (manifestEndpoints[staleName]) continue;
      await removeCompiledArtifact(root, staleName);
    }
  }

  const manifest: CompiledBackendManifest = {
    kind: COMPILED_MANIFEST_KIND,
    compiler_version: BACKEND_COMPILER_VERSION,
    catalog_hash: catalogHash,
    generated_at: new Date().toISOString(),
    endpoints: options.endpoint && existingManifest
      ? { ...existingManifest.endpoints, ...manifestEndpoints }
      : manifestEndpoints,
  };

  if (writeArtifacts) {
    await writeCompiledManifest(root, manifest);
  }

  return {
    ok: failed.length === 0,
    manifest,
    artifacts,
    recompiled,
    reused,
    failed,
    snapshot,
  };
}

export async function loadPushPayloadsFromCompiledCache(
  root: string,
  options: { force?: boolean } = {},
): Promise<{
  payloads: EndpointPushPayload[];
  reused: string[];
  missing: string[];
  manifest: CompiledBackendManifest | null;
}> {
  const manifest = options.force ? null : await readCompiledManifest(root);
  if (!manifest || manifest.compiler_version !== BACKEND_COMPILER_VERSION) {
    return { payloads: [], reused: [], missing: [], manifest: null };
  }

  const payloads: EndpointPushPayload[] = [];
  const reused: string[] = [];
  const missing: string[] = [];

  for (const entry of Object.values(manifest.endpoints)) {
    if (entry.status !== "fresh") {
      missing.push(entry.name);
      continue;
    }
    const artifact = await readCompiledArtifact(root, entry.name);
    if (!artifact || artifact.provenance.artifact_hash !== entry.artifact_hash) {
      missing.push(entry.name);
      continue;
    }
    payloads.push(artifact.pushPayload);
    reused.push(entry.name);
  }

  return { payloads, reused, missing, manifest };
}

export async function loadContractsFromCompiledCache(root: string): Promise<import("./effectiveWorkflows").EffectiveEndpointContract[] | null> {
  const manifest = await readCompiledManifest(root);
  if (!manifest || !isCompiledCacheGloballyValid(manifest, manifest.catalog_hash, BACKEND_COMPILER_VERSION)) {
    return null;
  }

  const contracts: import("./effectiveWorkflows").EffectiveEndpointContract[] = [];
  for (const entry of Object.values(manifest.endpoints)) {
    if (entry.status !== "fresh") continue;
    const artifact = await readCompiledArtifact(root, entry.name);
    if (!artifact) continue;
    contracts.push(artifact.contract);
  }

  return contracts.length ? contracts.sort((a, b) => a.name.localeCompare(b.name)) : null;
}

export {
  readCompiledArtifact,
  readCompiledManifest,
  isCompiledCacheGloballyValid,
  type CompiledBackendManifest,
  type CompiledEndpointArtifact,
  COMPILED_MANIFEST_REL,
  COMPILED_ENDPOINTS_DIR,
} from "./compiledIO";
