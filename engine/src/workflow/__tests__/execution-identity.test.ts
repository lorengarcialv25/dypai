import { describe, expect, it } from "bun:test";
import {
  ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE,
  bindWorkflowExecutionIdentity,
  buildTriggerIdentity,
  requireArtifactEndpointId,
  resolveArtifactEndpointId,
} from "../execution-identity";

describe("bindWorkflowExecutionIdentity", () => {
  it("adds the authoritative workflow and execution ids", () => {
    expect(bindWorkflowExecutionIdentity(
      { id: "user-1", role: "service_role" },
      "endpoint-1",
      "execution-1",
    )).toEqual({
      id: "user-1",
      role: "service_role",
      workflow_id: "endpoint-1",
      execution_id: "execution-1",
    });
  });

  it("does not trust stale identity ids from a caller", () => {
    expect(bindWorkflowExecutionIdentity(
      { workflow_id: "wrong-endpoint", execution_id: "wrong-execution" },
      "endpoint-2",
      "execution-2",
    )).toMatchObject({
      workflow_id: "endpoint-2",
      execution_id: "execution-2",
    });
  });

  it("preserves artifact_endpoint_id from the trigger identity", () => {
    expect(bindWorkflowExecutionIdentity(
      {
        endpoint_name: "stripe-payments",
        artifact_endpoint_id: "stripe-payments",
      },
      "uuid-endpoint",
      "execution-3",
    )).toMatchObject({
      endpoint_name: "stripe-payments",
      artifact_endpoint_id: "stripe-payments",
      workflow_id: "uuid-endpoint",
      execution_id: "execution-3",
    });
  });
});

describe("buildTriggerIdentity", () => {
  it("sets canonical artifact ownership and defaults endpoint_name to it", () => {
    expect(buildTriggerIdentity({
      base: { id: "webhook", role: "public" },
      artifactEndpointId: "stripe-payments",
      triggerSource: "webhook",
      executionId: "exec-1",
    })).toEqual({
      id: "webhook",
      role: "public",
      endpoint_name: "stripe-payments",
      artifact_endpoint_id: "stripe-payments",
      trigger_source: "webhook",
      execution_id: "exec-1",
    });
  });

  it("never uses a route prefix as artifact ownership", () => {
    // Regression: webhooks used to set endpoint_name = "webhooks/" + name,
    // which 403'd against manifest.endpointId = bare name.
    const identity = buildTriggerIdentity({
      artifactEndpointId: "stripe-payments",
      endpointName: "stripe-payments",
      triggerSource: "webhook",
    });
    expect(identity.artifact_endpoint_id).toBe("stripe-payments");
    expect(identity.endpoint_name).toBe("stripe-payments");
    expect(String(identity.artifact_endpoint_id)).not.toContain("webhooks/");
  });

  it("fails closed when the canonical name is missing", () => {
    expect(() => buildTriggerIdentity({ artifactEndpointId: "  " })).toThrow(
      ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE,
    );
    expect(() => requireArtifactEndpointId(null)).toThrow(
      ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE,
    );
  });
});

describe("resolveArtifactEndpointId", () => {
  it("reads the explicit Compute ownership field only", () => {
    expect(resolveArtifactEndpointId({
      endpoint_name: "webhooks/stripe-payments",
      artifact_endpoint_id: "stripe-payments",
    })).toBe("stripe-payments");
  });

  it("does not fall back to a prefixed endpoint_name or UUID workflow_id", () => {
    expect(resolveArtifactEndpointId({
      endpoint_name: "webhooks/stripe-payments",
      workflow_id: "00000000-0000-0000-0000-000000000001",
    })).toBe("");
  });
});

describe("trigger identity contracts", () => {
  // Each trigger type must set artifact ownership via the shared constructor.
  // A future trigger that invents a silent convention (route prefix, UUID, …)
  // should fail these contracts before it can ship.
  const cases = [
    { triggerSource: "http", artifactEndpointId: "orders-api", endpointName: "orders-api" },
    { triggerSource: "webhook", artifactEndpointId: "stripe-payments", endpointName: "stripe-payments" },
    { triggerSource: "schedule", artifactEndpointId: "nightly-sync", endpointName: "nightly-sync" },
    { triggerSource: "debug", artifactEndpointId: "lab-endpoint", endpointName: "lab-endpoint" },
  ] as const;

  for (const c of cases) {
    it(`${c.triggerSource}: artifact_endpoint_id === canonical system.endpoints.name`, () => {
      const identity = buildTriggerIdentity({
        artifactEndpointId: c.artifactEndpointId,
        endpointName: c.endpointName,
        triggerSource: c.triggerSource,
      });
      expect(identity.artifact_endpoint_id).toBe(c.artifactEndpointId);
      expect(identity.trigger_source).toBe(c.triggerSource);
      expect(String(identity.artifact_endpoint_id)).not.toMatch(/^(webhooks|schedule|debug)\//);
    });
  }

  it("webhook may keep a distinct job label without poisoning Compute ownership", () => {
    // Job/queue labels can still be route-prefixed; ownership must stay bare.
    const identity = buildTriggerIdentity({
      artifactEndpointId: "stripe-payments",
      endpointName: "stripe-payments",
      triggerSource: "webhook",
    });
    const jobLabel = `webhooks/${identity.endpoint_name}`;
    expect(jobLabel).toBe("webhooks/stripe-payments");
    expect(identity.artifact_endpoint_id).toBe("stripe-payments");
  });
});

describe("child workflow identity (agent tool / dypai.run)", () => {
  it("takes Compute ownership from the CHILD endpoint, never inheriting the caller's", () => {
    // Regression: tools.ts and helpers.ts built the child context with a plain
    // `...currentUser` spread. That carried the PARENT's artifact_endpoint_id
    // into the child, so every artifact-bound node inside the invoked workflow
    // was checked against the caller's manifest and 403'd.
    const parent = buildTriggerIdentity({
      base: { id: "u1" },
      artifactEndpointId: "parent-endpoint",
      triggerSource: "webhook",
    });

    const child = buildTriggerIdentity({
      base: { ...parent, agent_workflow_depth: 1 },
      artifactEndpointId: "child-endpoint",
      endpointName: "child-endpoint",
      triggerSource: "agent_tool",
      workflowId: "child-id",
    });

    expect(child.artifact_endpoint_id).toBe("child-endpoint");
    expect(child.artifact_endpoint_id).not.toBe(parent.artifact_endpoint_id);
    expect(child.endpoint_name).toBe("child-endpoint");
    expect(child.trigger_source).toBe("agent_tool");
    // Caller context that is NOT ownership must still survive.
    expect(child.id).toBe("u1");
    expect(child.agent_workflow_depth).toBe(1);
  });
});
