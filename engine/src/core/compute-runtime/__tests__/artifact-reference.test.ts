import { describe, expect, it } from "bun:test";
import { buildComputeArtifact } from "../artifact";
import { attachComputeArtifactReferences, computeArtifactReferenceSchema } from "../artifact-reference";

describe("compute artifact workflow references", () => {
  it("writes versioned metadata and a hot-path node reference", () => {
    const artifact = buildComputeArtifact({
      projectId: "project-a",
      endpointId: "endpoint-a",
      nodeId: "js-a",
      userCode: "function main(data) { return data; }",
      createdAt: "2026-07-11T00:00:00.000Z",
    });
    const workflow = attachComputeArtifactReferences({
      version: "2",
      nodes: [
        { id: "before", node_type: "database", parameters: {} },
        { id: "js-a", node_type: "javascript_code", parameters: { code: "function main(data) { return data; }" } },
      ],
      metadata: { compiler_version: "existing" },
    }, [artifact]) as any;

    const metadataRef = workflow.metadata.compute_artifacts["js-a"];
    const nodeRef = workflow.nodes[1].parameters.compute_artifact;
    expect(computeArtifactReferenceSchema.parse(metadataRef)).toEqual(nodeRef);
    expect(nodeRef.artifactHash).toBe(artifact.manifest.artifactHash);
    expect(workflow.metadata.compiler_version).toBe("existing");
    expect(workflow.nodes[0].parameters.compute_artifact).toBeUndefined();
  });

  it("rejects an artifact whose node is absent from workflow_code", () => {
    const artifact = buildComputeArtifact({
      projectId: "project-a",
      endpointId: "endpoint-a",
      nodeId: "missing",
      userCode: "function main() { return true; }",
    });
    expect(() => attachComputeArtifactReferences({ nodes: [] }, [artifact])).toThrow(/missing workflow nodes/);
  });
});
