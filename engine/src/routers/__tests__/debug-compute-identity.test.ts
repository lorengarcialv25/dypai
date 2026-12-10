import { describe, expect, test } from "bun:test";
import {
  assertRequestedEndpointOwnsCompute,
  bindDebugComputeIdentity,
  collectDebugComputeReferences,
  DebugComputeIdentityError,
  debugComputeWorkflowIdFromResolvedEndpoint,
  liveEndpointUuid,
  validateDebugComputeIdentity,
} from "../debug-compute-identity";

const PROJECT_ID = "11e27a2b-af93-4662-a0c3-49284f71898f";
const HASH = "a".repeat(64);

describe("debug Compute identity", () => {
  test("recovers endpoint ownership from the immutable registry manifest", () => {
    const references = collectDebugComputeReferences({
      nodes: [{
        id: "snap",
        node_type: "javascript_code",
        parameters: { compute_artifact: { artifactHash: HASH } },
      }],
    });

    expect(validateDebugComputeIdentity(references, [{
      artifact_hash: HASH,
      status: "ready",
      manifest: {
        artifactHash: HASH,
        projectId: PROJECT_ID,
        endpointId: "snapshot-campaigns",
        nodeId: "snap",
      },
    }], PROJECT_ID)).toEqual({ endpointName: "snapshot-campaigns" });
  });

  test("fails closed when the debug node does not own the artifact", () => {
    const references = [{ artifactHash: HASH, nodeId: "wrong-node" }];
    expect(() => validateDebugComputeIdentity(references, [{
      artifact_hash: HASH,
      status: "ready",
      manifest: {
        artifactHash: HASH,
        projectId: PROJECT_ID,
        endpointId: "snapshot-campaigns",
        nodeId: "snap",
      },
    }], PROJECT_ID)).toThrow("ownership mismatch");
  });

  test("rejects artifacts from more than one endpoint", () => {
    const secondHash = "b".repeat(64);
    expect(() => validateDebugComputeIdentity([
      { artifactHash: HASH, nodeId: "a" },
      { artifactHash: secondHash, nodeId: "b" },
    ], [
      {
        artifact_hash: HASH,
        status: "ready",
        manifest: { artifactHash: HASH, projectId: PROJECT_ID, endpointId: "one", nodeId: "a" },
      },
      {
        artifact_hash: secondHash,
        status: "ready",
        manifest: { artifactHash: secondHash, projectId: PROJECT_ID, endpointId: "two", nodeId: "b" },
      },
    ], PROJECT_ID)).toThrow("different endpoints");
  });

  test("ownership failures are DebugComputeIdentityError", () => {
    expect(() => validateDebugComputeIdentity(
      [{ artifactHash: HASH, nodeId: "snap" }],
      [],
      PROJECT_ID,
    )).toThrow(DebugComputeIdentityError);
  });
});

describe("debug Compute workflow_id", () => {
  const liveId = "5e5e5e5e-0000-4000-8000-00000000005c";

  test("keeps a live endpoint UUID", () => {
    expect(liveEndpointUuid(liveId)).toBe(liveId);
    expect(debugComputeWorkflowIdFromResolvedEndpoint({ id: liveId })).toBe(liveId);
  });

  test("omits workflow_id when the endpoint is unpublished", () => {
    expect(debugComputeWorkflowIdFromResolvedEndpoint(null)).toBeUndefined();
    expect(debugComputeWorkflowIdFromResolvedEndpoint({})).toBeUndefined();
    expect(debugComputeWorkflowIdFromResolvedEndpoint({ id: "draft:abc" })).toBeUndefined();
    expect(liveEndpointUuid("draft:abc")).toBeUndefined();
    expect(liveEndpointUuid("not-a-uuid")).toBeUndefined();
  });

  test("rejects a caller endpoint_name that does not own the artifact", () => {
    expect(() => assertRequestedEndpointOwnsCompute("other", "snapshot-campaigns"))
      .toThrow(DebugComputeIdentityError);
    expect(() => assertRequestedEndpointOwnsCompute("snapshot-campaigns", "snapshot-campaigns"))
      .not.toThrow();
    expect(() => assertRequestedEndpointOwnsCompute("", "snapshot-campaigns"))
      .not.toThrow();
  });
});

describe("bindDebugComputeIdentity", () => {
  const liveId = "5e5e5e5e-0000-4000-8000-00000000005c";
  const workflow = {
    nodes: [{
      id: "snap",
      node_type: "javascript_code",
      parameters: { compute_artifact: { artifactHash: HASH } },
    }],
  };
  const readyRow = {
    artifact_hash: HASH,
    status: "ready",
    manifest: {
      artifactHash: HASH,
      projectId: PROJECT_ID,
      endpointId: "snapshot-campaigns",
      nodeId: "snap",
    },
  };

  test("runs without a live endpoint row (first-build / unpublished)", async () => {
    const bound = await bindDebugComputeIdentity({
      workflow,
      projectId: PROJECT_ID,
      loadRegistry: async () => [readyRow],
      resolveEndpoint: async () => null,
    });
    expect(bound.computeIdentity).toEqual({ endpointName: "snapshot-campaigns" });
    expect(bound.endpointName).toBe("snapshot-campaigns");
    expect(bound.workflowId).toBeUndefined();
  });

  test("omits workflow_id for a draft overlay id", async () => {
    const bound = await bindDebugComputeIdentity({
      workflow,
      projectId: PROJECT_ID,
      loadRegistry: async () => [readyRow],
      resolveEndpoint: async () => ({ id: "draft:abc" }),
    });
    expect(bound.workflowId).toBeUndefined();
  });

  test("keeps a live UUID when the endpoint already exists", async () => {
    const bound = await bindDebugComputeIdentity({
      workflow,
      projectId: PROJECT_ID,
      loadRegistry: async () => [readyRow],
      resolveEndpoint: async () => ({ id: liveId }),
    });
    expect(bound.workflowId).toBe(liveId);
  });

  test("does not require a published row for workflows without Compute", async () => {
    const bound = await bindDebugComputeIdentity({
      workflow: { nodes: [{ id: "sql", node_type: "dypai_database" }] },
      projectId: PROJECT_ID,
      loadRegistry: async () => {
        throw new Error("registry must not be consulted");
      },
      resolveEndpoint: async () => {
        throw new Error("endpoint lookup must not run");
      },
    });
    expect(bound.computeIdentity).toBeNull();
    expect(bound.endpointName).toBe("admin-debug");
    expect(bound.workflowId).toBeUndefined();
  });

  test("rejects a caller endpoint_name that does not own the artifact", async () => {
    await expect(bindDebugComputeIdentity({
      workflow,
      projectId: PROJECT_ID,
      requestedEndpointName: "other-endpoint",
      loadRegistry: async () => [readyRow],
      resolveEndpoint: async () => null,
    })).rejects.toThrow(DebugComputeIdentityError);
  });
});
