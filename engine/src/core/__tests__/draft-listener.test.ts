import { beforeEach, describe, expect, it, mock } from "bun:test";

const invalidateCalls: Array<{ key?: string; mode: string; projectId?: string }> = [];

mock.module("../cache", () => ({
  invalidateEndpointCache: mock(async (key?: string, mode = "current", projectId?: string) => {
    invalidateCalls.push({ key, mode, projectId });
  }),
}));

describe("draft-listener cache invalidation", () => {
  beforeEach(async () => {
    invalidateCalls.length = 0;
    const { _resetDraftListenerForTests } = await import("../draft-listener");
    _resetDraftListenerForTests();
  });

  it("invalidates api-prefixed endpoint cache keys on draft NOTIFY", async () => {
    const { startDraftChangeListener } = await import("../draft-listener");

    const listeners = new Map<string, (payload: string) => void>();
    const sqlClient = {
      listen: mock(async (channel: string, handler: (payload: string) => void) => {
        listeners.set(channel, handler);
      }),
    };

    await startDraftChangeListener(sqlClient, "proj-123");

    const handler = listeners.get("draft_endpoints_changed");
    expect(handler).toBeDefined();

    handler!(JSON.stringify({
      op: "UPDATE",
      resource_type: "endpoint",
      resource_name: "create-order",
      resource_id: "00000000-0000-4000-8000-000000000001",
      pending_deletion: false,
    }));

    await Bun.sleep(10);

    expect(invalidateCalls).toEqual([
      { key: "api:create-order", mode: "draft", projectId: "proj-123" },
      { key: "create-order", mode: "draft", projectId: "proj-123" },
      {
        key: "api:00000000-0000-4000-8000-000000000001",
        mode: "draft",
        projectId: "proj-123",
      },
      {
        key: "00000000-0000-4000-8000-000000000001",
        mode: "draft",
        projectId: "proj-123",
      },
    ]);
  });
});
