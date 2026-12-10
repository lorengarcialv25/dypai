import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { computeArtifactReferenceSchema, type ComputeArtifactReference } from "./artifact-reference";

interface LatestPointer {
  buildId?: unknown;
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const cache = new Map<string, Promise<ComputeArtifactReference | null>>();

function safeSegment(value: string, label: string): string {
  if (!SAFE_SEGMENT.test(value)) throw new Error(`Invalid ${label} for local compute build lookup`);
  return value;
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function loadReference(
  buildsRoot: string,
  projectId: string,
  endpointName: string,
  nodeId: string,
): Promise<ComputeArtifactReference | null> {
  const project = safeSegment(projectId, "projectId");
  const endpoint = safeSegment(endpointName, "endpointName");
  safeSegment(nodeId, "nodeId");
  const projectRoot = join(buildsRoot, project);
  const latest = await readJson(join(projectRoot, "latest.json")) as LatestPointer;
  const buildId = safeSegment(String(latest.buildId || ""), "buildId");
  const buildRoot = join(projectRoot, buildId);
  const manifest = await readJson(join(buildRoot, "manifest.json"));
  if (manifest?.projectId !== projectId) throw new Error("Local compute build project identity mismatch");
  const payload = await readJson(join(buildRoot, "endpoints", `${endpoint}.push-payload.json`));
  const nodes = payload?.workflow_code?.nodes;
  if (!Array.isArray(nodes)) throw new Error(`Local compute build endpoint ${endpointName} has no workflow nodes`);
  const node = nodes.find((item: any) => item?.id === nodeId);
  if (!node) return null;
  return computeArtifactReferenceSchema.parse(node.parameters?.compute_artifact);
}

/** Explicit dev-only overlay. Production references always come from workflow_code. */
export function loadLocalComputeArtifactReference(input: {
  buildsRoot?: string;
  projectId: string;
  endpointName: string;
  nodeId: string;
}): Promise<ComputeArtifactReference | null> {
  const buildsRoot = input.buildsRoot || process.env.DYPAI_COMPUTE_LOCAL_BUILDS_ROOT || "";
  if (!buildsRoot) return Promise.resolve(null);
  const key = `${buildsRoot}\0${input.projectId}\0${input.endpointName}\0${input.nodeId}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = loadReference(buildsRoot, input.projectId, input.endpointName, input.nodeId);
    cache.set(key, pending);
  }
  return pending;
}

export function clearLocalComputeBuildCacheForTests(): void {
  cache.clear();
}
