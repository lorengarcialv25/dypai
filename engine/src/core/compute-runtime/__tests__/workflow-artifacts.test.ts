import { describe, expect, it } from "bun:test";
import { compileWorkflowJavaScriptArtifacts } from "../workflow-artifacts";

describe("workflow JavaScript artifact compiler", () => {
  it("compiles only javascript_code nodes and grants no implicit capabilities", () => {
    const artifacts = compileWorkflowJavaScriptArtifacts({
      projectId: "project-a",
      endpointId: "endpoint-a",
      createdAt: "2026-07-11T00:00:00.000Z",
      workflow: {
        nodes: [
          { id: "db", node_type: "database", parameters: {} },
          { id: "js-a", node_type: "javascript_code", parameters: { code: "function main(data) { return data; }" } },
          { id: "js-b", node_type: "javascript_code", parameters: { code: "function main() { return 2; }" } },
        ],
      },
    });
    expect(artifacts).toHaveLength(2);
    expect(artifacts.map((artifact) => artifact.manifest.nodeId)).toEqual(["js-a", "js-b"]);
    expect(artifacts.every((artifact) => artifact.manifest.capabilities.length === 0)).toBe(true);
  });

  it("uses an explicit capability resolver", () => {
    const [artifact] = compileWorkflowJavaScriptArtifacts({
      projectId: "project-a",
      endpointId: "endpoint-a",
      workflow: {
        nodes: [{ id: "js", node_type: "javascript_code", parameters: { code: "function main() { return 1; }" } }],
      },
      resolveCapabilities: () => ["db.user"],
    });
    expect(artifact.manifest.capabilities).toEqual(["db.user"]);
  });

  it("binds the node timeout into artifact limits", () => {
    const [artifact] = compileWorkflowJavaScriptArtifacts({
      projectId: "project-a",
      endpointId: "endpoint-a",
      workflow: {
        nodes: [{
          id: "js",
          node_type: "javascript_code",
          parameters: { code: "function main() { return 1; }", timeout_ms: 12_345 },
        }],
      },
    });
    expect(artifact.manifest.limits.wallTimeMs).toBe(12_345);
  });

  it("rejects duplicate node identities", () => {
    expect(() => compileWorkflowJavaScriptArtifacts({
      projectId: "project-a",
      endpointId: "endpoint-a",
      workflow: {
        nodes: [
          { id: "same", node_type: "javascript_code", parameters: { code: "function main(){}" } },
          { id: "same", node_type: "javascript_code", parameters: { code: "function main(){}" } },
        ],
      },
    })).toThrow(/Duplicate/);
  });
});
