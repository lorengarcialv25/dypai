/**
 * @internal
 * Optional debug/future disk artifact helpers.
 * Not used by validate/typegen/push/resolve hot paths.
 * Runtime artifacts live in the control plane as workflow_code.
 */
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EffectiveEndpointContract, EndpointPushPayload } from "./effectiveWorkflows";

export const COMPILED_ENDPOINT_KIND = "compiled-endpoint-v1" as const;
export const COMPILED_MANIFEST_KIND = "compiled-backend-manifest-v1" as const;
export const COMPILED_ENDPOINTS_DIR = "dypai/compiled/endpoints";
export const COMPILED_MANIFEST_REL = "dypai/compiled/manifest.json";

export type CompiledEndpointArtifact = {
  kind: typeof COMPILED_ENDPOINT_KIND;
  name: string;
  contract: EffectiveEndpointContract;
  pushPayload: EndpointPushPayload;
  provenance: {
    source_path: string;
    source_hash: string;
    workflow_hash: string;
    artifact_hash: string;
    compiler_version: string;
    catalog_hash: string | null;
    content_hash: string;
    generated_at: string;
  };
};

export type CompiledManifestEntry = {
  name: string;
  source_path: string;
  source_hash: string;
  workflow_hash: string;
  artifact_hash: string;
  artifact_path: string;
  status: "fresh" | "stale" | "failed";
};

export type CompiledBackendManifest = {
  kind: typeof COMPILED_MANIFEST_KIND;
  compiler_version: string;
  catalog_hash: string | null;
  generated_at: string;
  endpoints: Record<string, CompiledManifestEntry>;
};

function artifactRelPath(name: string): string {
  return `${COMPILED_ENDPOINTS_DIR}/${name}.json`;
}

function artifactFullPath(root: string, name: string): string {
  return join(root, artifactRelPath(name));
}

export async function readCompiledManifest(root: string): Promise<CompiledBackendManifest | null> {
  try {
    const raw = await readFile(join(root, COMPILED_MANIFEST_REL), "utf-8");
    const parsed = JSON.parse(raw) as CompiledBackendManifest;
    if (parsed?.kind !== COMPILED_MANIFEST_KIND || !parsed.endpoints) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function readCompiledArtifact(root: string, name: string): Promise<CompiledEndpointArtifact | null> {
  try {
    const raw = await readFile(artifactFullPath(root, name), "utf-8");
    const parsed = JSON.parse(raw) as CompiledEndpointArtifact;
    if (parsed?.kind !== COMPILED_ENDPOINT_KIND || parsed.name !== name) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writeCompiledArtifact(root: string, artifact: CompiledEndpointArtifact): Promise<void> {
  const full = artifactFullPath(root, artifact.name);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, `${JSON.stringify(artifact, null, 2)}\n`, "utf-8");
}

export async function writeCompiledManifest(root: string, manifest: CompiledBackendManifest): Promise<void> {
  await mkdir(join(root, "dypai", "compiled"), { recursive: true });
  await writeFile(join(root, COMPILED_MANIFEST_REL), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
}

export async function collectCompiledEndpointNames(root: string): Promise<string[]> {
  const dir = join(root, COMPILED_ENDPOINTS_DIR);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name.replace(/\.json$/i, ""))
    .sort((a, b) => a.localeCompare(b));
}

export async function removeCompiledArtifact(root: string, name: string): Promise<void> {
  await rm(artifactFullPath(root, name), { force: true });
}

export function artifactPathForEndpoint(name: string): string {
  return artifactRelPath(name);
}

export function isCompiledCacheGloballyValid(
  manifest: CompiledBackendManifest | null,
  catalogHash: string | null,
  compilerVersion: string,
): boolean {
  if (!manifest) return false;
  return manifest.compiler_version === compilerVersion
    && manifest.catalog_hash === catalogHash;
}

export function manifestEntryIsFresh(
  manifest: CompiledBackendManifest,
  entry: CompiledManifestEntry,
  sourceHash: string,
  compilerVersion: string,
): boolean {
  return entry.status === "fresh"
    && entry.source_hash === sourceHash
    && manifest.compiler_version === compilerVersion;
}
