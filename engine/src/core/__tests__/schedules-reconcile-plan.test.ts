import { describe, expect, test } from "bun:test";
import { planScheduleReconciliation } from "../schedules";

// DYP-411: reconciliation touches only differences and never resurrects an
// older definition over a scheduler armed from a newer row.
const P = "11111111-1111-1111-1111-111111111111";
const row = (id: string, over: Partial<{ desired: boolean; reason: string; cron_expression: string; timezone: string; version: number; workflow_hash: string | null }> = {}) => ({
  id, desired: true, cron_expression: "*/5 * * * *", timezone: "UTC", version: 3, workflow_hash: "h1", ...over,
});
const armed = (id: string, over: Partial<{ pattern: string; tz: string; projectId: string | null; scheduleVersion: number | null; workflowHash: string | null }> = {}) => ({
  key: `schedule:${id}`, scheduleId: id, next: 1, pattern: "*/5 * * * *", tz: "UTC", projectId: P, scheduleVersion: 3, workflowHash: "h1", ...over,
});
const actions = (plan: ReturnType<typeof planScheduleReconciliation>) => Object.fromEntries(plan.map((p) => [p.schedule_id, p.action]));

describe("planScheduleReconciliation", () => {
  test("arms what is desired and missing; leaves identical schedulers alone", () => {
    const plan = planScheduleReconciliation(P, [row("a"), row("b")], [armed("b")]);
    expect(actions(plan)).toEqual({ a: "armed", b: "unchanged" });
  });

  test("re-arms when pattern, timezone, version or workflow hash changed", () => {
    const plan = planScheduleReconciliation(P, [
      row("p", { cron_expression: "*/7 * * * *" }),
      row("t", { timezone: "Europe/Madrid" }),
      row("v", { version: 4 }),
      row("h", { workflow_hash: "h2" }),
    ], [armed("p"), armed("t"), armed("v"), armed("h")]);
    expect(actions(plan)).toEqual({ p: "updated", t: "updated", v: "updated", h: "updated" });
  });

  test("never overwrites a scheduler armed from a newer row version (stale reader)", () => {
    const plan = planScheduleReconciliation(P, [row("n", { version: 3 })], [armed("n", { scheduleVersion: 5, pattern: "0 * * * *" })]);
    expect(plan[0]).toMatchObject({ action: "skipped_newer_scheduler", armed_version: 5, row_version: 3 });
  });

  test("a legacy scheduler without markers is treated as changed once, then unchanged", () => {
    const first = planScheduleReconciliation(P, [row("l")], [armed("l", { scheduleVersion: null, workflowHash: null })]);
    expect(first[0].action).toBe("updated");
    const second = planScheduleReconciliation(P, [row("l")], [armed("l")]);
    expect(second[0].action).toBe("unchanged");
  });

  test("stale inactive rows also preserve a newer reactivated scheduler", () => {
    const plan = planScheduleReconciliation(P, [row("n", { desired: false, version: 1 })], [armed("n", { scheduleVersion: 2 })]);
    expect(plan[0].action).toBe("skipped_newer_scheduler");
  });

  test("disarms what exists but is no longer desired; reports inactive rows without a scheduler as inert", () => {
    const plan = planScheduleReconciliation(P, [
      row("off", { desired: false, reason: "schedule_inactive" }),
      row("paused", { desired: false, reason: "project_inactive" }),
      row("never", { desired: false, reason: "endpoint_inactive" }),
    ], [armed("off"), armed("paused")]);
    expect(plan).toEqual([
      { schedule_id: "off", action: "disarmed", reason: "schedule_inactive" },
      { schedule_id: "paused", action: "disarmed", reason: "project_inactive" },
      { schedule_id: "never", action: "unchanged_inactive", reason: "endpoint_inactive" },
    ]);
  });

  test("removes orphans of THIS project only; other projects' schedulers on the shared queue are untouched", () => {
    const plan = planScheduleReconciliation(P, [row("a")], [
      armed("a"),
      armed("gone", { projectId: P }),
      armed("theirs", { projectId: "22222222-2222-2222-2222-222222222222" }),
      armed("unknown-owner", { projectId: null }),
    ]);
    expect(actions(plan)).toEqual({ a: "unchanged", gone: "orphan_removed" });
  });

  test("an identical definition produces no writes at all", () => {
    const plan = planScheduleReconciliation(P, [row("a"), row("b", { desired: false })], [armed("a")]);
    expect(plan.every((p) => p.action === "unchanged" || p.action === "unchanged_inactive")).toBe(true);
  });
});
