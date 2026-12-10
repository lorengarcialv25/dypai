import { describe, expect, test } from "bun:test";
import {
  buildComputeRpcIdentity,
  MAX_RPC_BODY_BYTES,
  readRpcBodyWithLimit,
} from "../internal-compute-rpc";

const requestWithBody = (body: string) => new Request("http://engine.test/internal/compute/rpc", {
  method: "POST",
  body,
});

describe("Compute RPC execution identity", () => {
  test("carries signed root correlation for an anonymous public execution", () => {
    expect(buildComputeRpcIdentity({
      userId: null,
      userRole: null,
      requestId: "request-root-a",
      depth: 1,
    })).toEqual({
      request_id: "request-root-a",
      agent_workflow_depth: 1,
      agent_workflow_stack: [],
    });
  });

  test("does not invent identity for an old anonymous grant", () => {
    expect(buildComputeRpcIdentity({
      userId: null,
      userRole: null,
      requestId: null,
      depth: 0,
    })).toBeUndefined();
  });
});

describe("Compute RPC body limit", () => {
  test("uses a 2 MiB hard limit", () => {
    expect(MAX_RPC_BODY_BYTES).toBe(2 * 1024 * 1024);
  });

  test("accepts a body exactly at the limit", async () => {
    const body = "x".repeat(MAX_RPC_BODY_BYTES);
    const result = await readRpcBodyWithLimit(requestWithBody(body));

    expect(result.ok).toBe(true);
    expect(result.bytes).toBe(MAX_RPC_BODY_BYTES);
  });

  test("rejects a body one byte over the limit", async () => {
    const body = "x".repeat(MAX_RPC_BODY_BYTES + 1);
    const result = await readRpcBodyWithLimit(requestWithBody(body));

    expect(result.ok).toBe(false);
    expect(result.bytes).toBeGreaterThan(MAX_RPC_BODY_BYTES);
  });

  test("counts UTF-8 bytes instead of JavaScript characters", async () => {
    const result = await readRpcBodyWithLimit(requestWithBody("€"), 2);

    expect(result).toEqual({ ok: false, bytes: 3 });
  });
});
