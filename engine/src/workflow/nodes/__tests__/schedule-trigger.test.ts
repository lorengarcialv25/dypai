import { describe, it, expect } from "bun:test";
import { ScheduleTriggerNode } from "../schedule-trigger";
import { mockContext } from "./helpers";

describe("Schedule Trigger Node", () => {
  it("generates interval cron (minutes)", async () => {
    const ctx = mockContext({ schedule_type: "interval", interval_value: 15, interval_unit: "minutes", timezone: "UTC" });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.trigger).toBe("schedule");
    expect(result.schedule.cron_expression).toBe("*/15 * * * *");
    expect(result.fired_at).toBeTruthy();
  });

  it("generates interval cron (hours)", async () => {
    const ctx = mockContext({ schedule_type: "interval", interval_value: 2, interval_unit: "hours", timezone: "UTC" });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.schedule.cron_expression).toBe("0 */2 * * *");
  });

  it("generates interval cron (seconds)", async () => {
    const ctx = mockContext({ schedule_type: "interval", interval_value: 30, interval_unit: "seconds", timezone: "UTC" });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.schedule.cron_expression).toBe("*/30 * * * * *");
  });

  it("passes through custom cron expression", async () => {
    const ctx = mockContext({ schedule_type: "cron", cron_expression: "0 9 * * 1-5", timezone: "America/New_York" });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.schedule.cron_expression).toBe("0 9 * * 1-5");
    expect(result.schedule.timezone).toBe("America/New_York");
  });

  it("generates interval cron (days)", async () => {
    const ctx = mockContext({ schedule_type: "interval", interval_value: 3, interval_unit: "days", timezone: "UTC" });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.schedule.cron_expression).toBe("0 0 */3 * *");
  });

  it("generates daily cron", async () => {
    const ctx = mockContext({ schedule_type: "daily", daily_hour: 9, daily_minute: 30, timezone: "UTC" });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.schedule.cron_expression).toBe("30 9 * * *");
  });

  it("generates daily cron at midnight (hour=0, minute=0)", async () => {
    const ctx = mockContext({ schedule_type: "daily", daily_hour: 0, daily_minute: 0, timezone: "UTC" });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.schedule.cron_expression).toBe("0 0 * * *");
  });

  it("includes initial data in output", async () => {
    const ctx = mockContext({ schedule_type: "interval", interval_value: 5, interval_unit: "minutes", timezone: "UTC" }, { initialData: { source: "cron" } });
    const result = await ScheduleTriggerNode.run(ctx);
    expect(result.data).toEqual({ source: "cron" });
  });
});
