import { describe, expect, it } from "bun:test";
import { InMemoryComputeBudgetLedger, RedisComputeBudgetLedger } from "../budget-ledger";
import { createComputeCapabilityToken, verifyComputeCapabilityToken } from "../capability-token";

const secret = "budget-test-secret-0123456789abcdef0123456789abcdef";

const claims = () => verifyComputeCapabilityToken(secret, createComputeCapabilityToken(secret, {
  projectId: "project-a",
  endpointId: "endpoint-a",
  nodeId: "node-a",
  artifactHash: "a".repeat(64),
  invocationId: "invocation-a",
  capabilities: ["db.user"],
  budgets: { db: 2, http: 0, storage: 1, dypai: 0 },
}));

describe("compute invocation budget ledger", () => {
  it("counts across RPC calls and fails closed at the signed budget", async () => {
    const ledger = new InMemoryComputeBudgetLedger();
    expect(await ledger.consume(claims(), "db")).toMatchObject({ allowed: true, used: 1, remaining: 1 });
    expect(await ledger.consume(claims(), "db")).toMatchObject({ allowed: true, used: 2, remaining: 0 });
    expect(await ledger.consume(claims(), "db")).toMatchObject({ allowed: false, used: 2, remaining: 0 });
  });

  it("denies helpers with a zero budget", async () => {
    const result = await new InMemoryComputeBudgetLedger().consume(claims(), "http");
    expect(result.allowed).toBe(false);
  });

  it("uses one atomic Redis eval and rejects malformed backend responses", async () => {
    const calls: unknown[][] = [];
    const ledger = new RedisComputeBudgetLedger({
      async eval(...args: unknown[]) {
        calls.push(args);
        return [1, 1, 2];
      },
    });
    expect(await ledger.consume(claims(), "db")).toMatchObject({ allowed: true, used: 1, limit: 2 });
    expect(calls).toHaveLength(1);

    const malformed = new RedisComputeBudgetLedger({ async eval() { return null; } });
    expect(malformed.consume(claims(), "db")).rejects.toThrow(/Invalid Redis/);
  });
});
