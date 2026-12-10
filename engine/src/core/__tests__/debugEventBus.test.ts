import { beforeEach, describe, expect, it, mock } from "bun:test";

const redisStore = new Map<string, string[]>();

mock.module("../redis", () => ({
  redisClient: {
    getClient: () => ({
      async rpush(key: string, ...values: string[]) {
        const current = redisStore.get(key) || [];
        current.push(...values);
        redisStore.set(key, current);
        return current.length;
      },
      async expire() {
        return 1;
      },
      async publish() {
        return 1;
      },
      async lrange(key: string, start: number, end: number) {
        const current = redisStore.get(key) || [];
        return current.slice(start, end < 0 ? undefined : end + 1);
      },
    }),
  },
}));

const { debugEventBus } = await import("../debugEventBus");

describe("debugEventBus", () => {
  beforeEach(() => {
    redisStore.clear();
  });

  it("redacts secrets and truncates oversized payloads", async () => {
    const executionId = `exec-${crypto.randomUUID()}`;
    const hugeString = "x".repeat(1400);

    await debugEventBus.emit({
      execution_id: executionId,
      type: "node_completed",
      node_id: "node_1",
      node_type: "http_request",
      node_label: "HTTP Request",
      payload: {
        token: "super-secret-token",
        nested: {
          authorization: "Bearer abc",
          body: hugeString,
        },
        items: Array.from({ length: 40 }, (_, index) => ({ index, password: "hidden" })),
      },
    }, { debug: true });

    const [event] = await debugEventBus.getEvents(executionId);

    expect(event.level).toBe("info");
    expect(event.cat).toBe("node");
    expect(event.payload.token).toBe("[REDACTED]");
    expect(event.payload.nested.authorization).toBe("[REDACTED]");
    expect(event.payload.nested.body).toContain("[truncated");
    expect(Array.isArray(event.payload.items)).toBe(true);
    expect(event.payload.items.at(-1)).toContain("[... ");
    expect(event.payload.items[0].password).toBe("[REDACTED]");
  });

  it("round-trips the new structured event format", async () => {
    const executionId = `exec-${crypto.randomUUID()}`;
    await debugEventBus.emit({
      execution_id: executionId,
      type: "execution_failed",
      level: "error",
      cat: "workflow",
      msg: "Workflow failed",
      error: "boom",
      error_type: "Error",
      payload: {
        workflow_id: "wf_123",
        endpoint_name: "users/create",
      },
    });

    const [event] = await debugEventBus.getEvents(executionId);

    expect(event.execution_id).toBe(executionId);
    expect(event.type).toBe("execution_failed");
    expect(event.level).toBe("error");
    expect(event.cat).toBe("workflow");
    expect(event.msg).toBe("Workflow failed");
    expect(event.error).toBe("boom");
    expect(event.error_type).toBe("Error");
    expect(event.payload.workflow_id).toBe("wf_123");
  });

  it("persists sanitized stack and failure_snapshot on node_failed events", async () => {
    const executionId = `exec-${crypto.randomUUID()}`;

    await debugEventBus.emit({
      execution_id: executionId,
      type: "node_failed",
      node_id: "node_7",
      node_type: "http_request",
      node_label: "Call external API",
      error: "Request failed",
      error_type: "Error",
      error_stack: "Error: Request failed\n    at fetch (engine/src/workflow/nodes/http_request/index.ts:42:10)",
      failure_snapshot: {
        nodes_results: { node_1: { ok: true }, node_2: { value: 42 } },
        nodes_inputs: { node_7: { url: "https://api.example.com", token: "sk-abcdef12345" } },
      },
    }, { debug: true });

    const [event] = await debugEventBus.getEvents(executionId);

    expect(event.type).toBe("node_failed");
    expect(event.error_stack).toContain("http_request/index.ts:42:10");
    expect(event.failure_snapshot).toBeDefined();
    expect(event.failure_snapshot?.nodes_results.node_1).toEqual({ ok: true });
    // Sensitive keys inside the snapshot must be redacted
    expect(event.failure_snapshot?.nodes_inputs.node_7.token).toBe("[REDACTED]");
    expect(event.failure_snapshot?.nodes_inputs.node_7.url).toBe("https://api.example.com");
  });

  it("supports the branch_decided event type", async () => {
    const executionId = `exec-${crypto.randomUUID()}`;

    await debugEventBus.emit({
      execution_id: executionId,
      type: "branch_decided",
      node_id: "logic_1",
      node_type: "logic",
      node_label: "If user is admin",
      payload: { branch_type: "if_else", condition_result: true, path_taken: "true" },
    }, { debug: true });

    const [event] = await debugEventBus.getEvents(executionId);

    expect(event.type).toBe("branch_decided");
    expect(event.cat).toBe("node");
    expect(event.payload.path_taken).toBe("true");
    expect(event.payload.condition_result).toBe(true);
    expect(event.msg).toContain("Branch decided");
  });

  // ── Keep-on-failure routing (production hot-path saving) ──────────────────

  it("does NOT touch Redis for a successful non-debug execution", async () => {
    const executionId = `exec-${crypto.randomUUID()}`;

    await debugEventBus.emit({ execution_id: executionId, type: "execution_started" });
    await debugEventBus.emit({
      execution_id: executionId, type: "node_started", node_id: "n1", node_type: "logic",
    });
    await debugEventBus.emit({
      execution_id: executionId, type: "node_completed", node_id: "n1", node_type: "logic",
    });
    await debugEventBus.emit({ execution_id: executionId, type: "execution_completed" });

    // Successful prod run → buffered then discarded → zero Redis writes.
    expect(redisStore.get(`debug:events:${executionId}`)).toBeUndefined();
    expect(await debugEventBus.getEvents(executionId)).toEqual([]);
  });

  it("refreshes the buffered trace TTL on every non-debug event", async () => {
    const executionId = `exec-${crypto.randomUUID()}`;
    const bus = debugEventBus as any;

    await debugEventBus.emit({ execution_id: executionId, type: "execution_started" });
    const firstExpiresAt = bus.buffer.get(executionId).expiresAt;

    await new Promise((resolve) => setTimeout(resolve, 5));
    await debugEventBus.emit({
      execution_id: executionId, type: "node_started", node_id: "n1", node_type: "http_request",
    });
    const secondExpiresAt = bus.buffer.get(executionId).expiresAt;

    expect(secondExpiresAt).toBeGreaterThan(firstExpiresAt);
    await debugEventBus.emit({ execution_id: executionId, type: "execution_completed" });
  });

  it("flushes the full buffered trace to Redis when a non-debug execution FAILS", async () => {
    const executionId = `exec-${crypto.randomUUID()}`;

    await debugEventBus.emit({ execution_id: executionId, type: "execution_started" });
    await debugEventBus.emit({
      execution_id: executionId, type: "node_started", node_id: "n1", node_type: "http_request",
    });
    await debugEventBus.emit({
      execution_id: executionId, type: "node_failed", node_id: "n1", node_type: "http_request",
      error: "boom",
    });
    await debugEventBus.emit({
      execution_id: executionId, type: "execution_failed", error: "boom",
    });

    // Failure → the whole trace (started + node_started + node_failed + failed)
    // is persisted so telemetry.fetchFailureTrace + the dashboard can read it.
    const events = await debugEventBus.getEvents(executionId);
    expect(events.map((e) => e.type)).toEqual([
      "execution_started",
      "node_started",
      "node_failed",
      "execution_failed",
    ]);
  });
});
