import { describe, expect, test } from "bun:test";
import { jobWaitTimeoutMs } from "../timeouts";
import type { WorkerPayload } from "../protocol";

const basePayload = (overrides: Partial<WorkerPayload> = {}): WorkerPayload => ({
  endpointName: "test",
  workflow: { nodes: [], edges: [] },
  data: {},
  identity: {},
  projectId: "project-1",
  ...overrides,
});

describe("jobWaitTimeoutMs", () => {
  test("uses global job timeout when workflow has no override", () => {
    expect(jobWaitTimeoutMs(basePayload())).toBeGreaterThanOrEqual(120_000);
  });

  test("extends wait timeout from workflow timeout_seconds", () => {
    expect(jobWaitTimeoutMs(basePayload({
      workflow: { nodes: [], edges: [], timeout_seconds: 180 },
    }))).toBe(185_000);
  });

  test("extends wait timeout from project plan when workflow has no override", () => {
    expect(jobWaitTimeoutMs(basePayload({
      projectConfig: {
        project_id: "project-1",
        database_url: "postgres://example",
        plan: "test",
        workflow_timeout_seconds: 200,
      } as unknown as WorkerPayload["projectConfig"],
    }))).toBe(205_000);
  });

  test("workflow timeout has priority over project plan", () => {
    expect(jobWaitTimeoutMs(basePayload({
      workflow: { nodes: [], edges: [], timeout_seconds: 180 },
      projectConfig: {
        project_id: "project-1",
        database_url: "postgres://example",
        plan: "test",
        workflow_timeout_seconds: 240,
      } as unknown as WorkerPayload["projectConfig"],
    }))).toBe(185_000);
  });
});
