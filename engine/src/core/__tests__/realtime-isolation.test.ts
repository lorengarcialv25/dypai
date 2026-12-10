import { describe, expect, test } from "bun:test";
import { canDeliverToProject, channelKey } from "../realtime";

// Guards the cross-tenant fix: broadcastChange must never deliver a project's
// DB changes to another project's WebSocket clients (pool mode).
describe("canDeliverToProject (realtime tenant isolation)", () => {
  test("delivers within the same project", () => {
    expect(canDeliverToProject("proj_a", "proj_a")).toBe(true);
  });

  test("blocks delivery across different projects", () => {
    expect(canDeliverToProject("proj_a", "proj_b")).toBe(false);
  });

  test("no source project (dedicated mode) does not cross-check", () => {
    expect(canDeliverToProject(undefined, "proj_a")).toBe(true);
  });

  test("no client project does not cross-check", () => {
    expect(canDeliverToProject("proj_a", undefined)).toBe(true);
  });

  test("both unknown does not cross-check", () => {
    expect(canDeliverToProject(undefined, undefined)).toBe(true);
  });
});

// Guards C6: channels/presence are namespaced by projectId internally, so two
// projects using the same channel name stay isolated and a client in one project
// can never reach another project's channel.
describe("channelKey (realtime channel/presence isolation)", () => {
  test("different projects get different keys for the same channel name", () => {
    expect(channelKey("projA", "chat")).not.toBe(channelKey("projB", "chat"));
  });

  test("same project + channel is stable", () => {
    expect(channelKey("projA", "chat")).toBe(channelKey("projA", "chat"));
  });

  test("dedicated / no-project mode uses the raw channel name", () => {
    expect(channelKey(undefined, "chat")).toBe("chat");
  });

  test("a client cannot forge another project's key via the channel name", () => {
    // No channel name a project-A client picks can equal project-B's internal key.
    const bKey = channelKey("projB", "chat");
    for (const crafted of ["chat", "projB chat", "../projB/chat", "projBchat"]) {
      expect(channelKey("projA", crafted)).not.toBe(bKey);
    }
  });
});
