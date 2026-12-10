import { describe, expect, it } from "bun:test";
import { createComputeCapabilityToken, verifyComputeCapabilityToken } from "../capability-token";
import { authorizeComputeRpcCall } from "../rpc-policy";

const secret = "rpc-policy-secret-0123456789abcdef0123456789abcdef";

const claims = (
  capabilities: Array<"db.user" | "db.project" | "storage.user" | "storage.project" | "http.allowlist" | "dypai.invoke">,
  userId: string | null = "user-a",
  httpAllowedHosts: string[] = [],
) =>
  verifyComputeCapabilityToken(secret, createComputeCapabilityToken(secret, {
    projectId: "project-a",
    endpointId: "endpoint-a",
    nodeId: "node-a",
    artifactHash: "a".repeat(64),
    invocationId: crypto.randomUUID(),
    userId,
    capabilities,
    httpAllowedHosts,
    budgets: { db: 5, http: 5, storage: 5, dypai: 5 },
  }));

describe("compute RPC policy", () => {
  it("selects user scope only with a bound user identity", () => {
    expect(authorizeComputeRpcCall(claims(["db.user"]), "db", "select").scope).toBe("user");
    expect(() => authorizeComputeRpcCall(claims(["db.user"], null), "db", "select")).toThrow(/denied/);
  });

  it("keeps project scope explicit", () => {
    expect(authorizeComputeRpcCall(claims(["db.project"], null), "db", "query").scope).toBe("project");
    expect(authorizeComputeRpcCall(claims(["storage.project"], null), "storage", "list").scope).toBe("project");
  });

  it("requires explicit egress and nested-invocation capabilities", () => {
    expect(() => authorizeComputeRpcCall(claims([]), "http", "get")).toThrow(/denied/);
    expect(() => authorizeComputeRpcCall(claims(["http.allowlist"]), "http", "get"))
      .toThrow(/signed domain list/);
    expect(authorizeComputeRpcCall(
      claims(["http.allowlist"], null, ["api.stripe.com"]), "http", "post",
    )).toMatchObject({ scope: "allowlist", allowedHosts: ["api.stripe.com"] });
    expect(authorizeComputeRpcCall(claims(["dypai.invoke"]), "dypai", "run").scope).toBe("invoke");
  });

  it("rejects prototype and unknown operations before dispatch", () => {
    expect(() => authorizeComputeRpcCall(claims(["db.project"]), "db", "constructor")).toThrow(/operation denied/);
    expect(() => authorizeComputeRpcCall(claims(["storage.project"]), "storage", "__proto__")).toThrow(/operation denied/);
  });
});
