import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as configModule from "../config";
import { syncScheduleById } from "../schedules";

let settingsSpy: ReturnType<typeof spyOn>;

afterEach(() => {
  settingsSpy?.mockRestore?.();
});

function mockSettings(overrides: Record<string, unknown>) {
  const real = configModule.getSettings();
  settingsSpy = spyOn(configModule, "getSettings").mockReturnValue({
    ...real,
    ...overrides,
  } as ReturnType<typeof configModule.getSettings>);
}

describe("syncScheduleById runtime guards", () => {
  test("returns a clear error when WORKER_MODE is not distributed", async () => {
    mockSettings({ WORKER_MODE: "local", REDIS_URL: "redis://localhost:6379" });

    await expect(syncScheduleById("00000000-0000-0000-0000-000000000001")).rejects.toThrow(
      /WORKER_MODE=distributed/
    );
  });

  test("returns a clear error when REDIS_URL is missing", async () => {
    mockSettings({ WORKER_MODE: "distributed", REDIS_URL: "" });

    await expect(syncScheduleById("00000000-0000-0000-0000-000000000001")).rejects.toThrow(
      /REDIS_URL/
    );
  });
});
