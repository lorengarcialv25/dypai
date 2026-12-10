import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearLocalComputeBuildCacheForTests, loadLocalComputeArtifactReference } from "../local-build-reference";

const roots: string[] = [];
afterEach(async () => {
  clearLocalComputeBuildCacheForTests();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("local compute build overlay", () => {
  it("loads a project-bound reference from the latest immutable build", async () => {
    const root = await mkdtemp(join(tmpdir(), "dypai-local-build-"));
    roots.push(root);
    const projectId = "project-a";
    const buildId = "build-1";
    const projectRoot = join(root, projectId);
    const buildRoot = join(projectRoot, buildId);
    await mkdir(join(buildRoot, "endpoints"), { recursive: true });
    await writeFile(join(projectRoot, "latest.json"), JSON.stringify({ buildId }));
    await writeFile(join(buildRoot, "manifest.json"), JSON.stringify({ projectId }));
    await writeFile(join(buildRoot, "endpoints", "endpoint-a.push-payload.json"), JSON.stringify({
      workflow_code: {
        nodes: [{
          id: "node-a",
          parameters: {
            compute_artifact: {
              artifactHash: "a".repeat(64),
              sourceHash: "b".repeat(64),
              runtime: "deno-v1",
              capabilities: [],
              limits: {
                memoryMb: 128,
                wallTimeMs: 5_000,
                cpuSoftMs: 100,
                cpuHardMs: 250,
                responseBytes: 1_048_576,
                logEntries: 50,
              },
            },
          },
        }],
      },
    }));

    const reference = await loadLocalComputeArtifactReference({
      buildsRoot: root,
      projectId,
      endpointName: "endpoint-a",
      nodeId: "node-a",
    });
    expect(reference?.artifactHash).toBe("a".repeat(64));
  });

  it("rejects path traversal segments", () => {
    expect(loadLocalComputeArtifactReference({
      buildsRoot: "/tmp",
      projectId: "project-a",
      endpointName: "../../secrets",
      nodeId: "node-a",
    })).rejects.toThrow(/Invalid endpointName/);
  });
});
