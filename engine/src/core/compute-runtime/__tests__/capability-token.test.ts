import { describe, expect, it } from "bun:test";
import { aiBillingOriginStorage } from "../../ai-billing-origin";
import {
  createComputeCapabilityToken,
  peekComputeCapabilityProjectId,
  requireComputeCapability,
  verifyComputeCapabilityToken,
} from "../capability-token";

const secret = "compute-test-secret-0123456789abcdef0123456789abcdef";
const identity = {
  projectId: "project-a",
  endpointId: "endpoint-a",
  nodeId: "node-a",
  artifactHash: "a".repeat(64),
  invocationId: "invocation-a",
};

const create = () => createComputeCapabilityToken(secret, {
  ...identity,
  requestId: "request-root-a",
  userId: "user-a",
  userRole: "authenticated",
  capabilities: ["storage.user", "db.user", "db.user"],
  budgets: { db: 10, http: 2, storage: 5, dypai: 1 },
  ttlSeconds: 60,
});

describe("compute RPC capability token", () => {
  it("preserves trusted MCP funding when a Compute helper calls another endpoint", () => {
    const token = aiBillingOriginStorage.run("mcp", create);
    expect(verifyComputeCapabilityToken(secret, token, identity).aiBillingOrigin).toBe("mcp");
    expect(verifyComputeCapabilityToken(secret, create(), identity).aiBillingOrigin).toBeUndefined();
  });
  it("binds project, endpoint, node, invocation and user", () => {
    const claims = verifyComputeCapabilityToken(secret, create(), identity);
    expect(claims.userId).toBe("user-a");
    expect(claims.requestId).toBe("request-root-a");
    expect(claims.capabilities).toEqual(["db.user", "storage.user"]);
    expect(claims.budgets.db).toBe(10);
    expect(claims.artifactHash).toBe("a".repeat(64));
  });

  it("rejects cross-project and cross-invocation reuse", () => {
    const token = create();
    expect(() => verifyComputeCapabilityToken(secret, token, { ...identity, projectId: "project-b" }))
      .toThrow(/projectId/);
    expect(() => verifyComputeCapabilityToken(secret, token, { ...identity, invocationId: "invocation-b" }))
      .toThrow(/invocationId/);
  });

  it("rejects a token signed by another project secret", () => {
    expect(() => verifyComputeCapabilityToken("other-project-secret-0123456789abcdef0123456789abcdef", create(), identity))
      .toThrow();
  });

  it("peeks only the routing project before mandatory verification", () => {
    expect(peekComputeCapabilityProjectId(create())).toBe("project-a");
    expect(peekComputeCapabilityProjectId("not-a-jwt")).toBeNull();
  });

  it("fails closed for undeclared capabilities", () => {
    const claims = verifyComputeCapabilityToken(secret, create(), identity);
    expect(() => requireComputeCapability(claims, "http.allowlist")).toThrow(/denied/);
    expect(() => requireComputeCapability(claims, "db.user")).not.toThrow();
  });

  it("requires a strong signing secret", () => {
    expect(() => createComputeCapabilityToken("short", {
      ...identity,
      capabilities: [],
      budgets: { db: 0, http: 0, storage: 0, dypai: 0 },
    })).toThrow(/32/);
  });

  it("keeps tokens minted before request correlation compatible", () => {
    const token = createComputeCapabilityToken(secret, {
      ...identity,
      capabilities: [],
      budgets: { db: 0, http: 0, storage: 0, dypai: 0 },
    });
    expect(verifyComputeCapabilityToken(secret, token, identity).requestId).toBeNull();
  });
});
