import { describe, expect, test } from "bun:test";
import { requestProjectIdStorage } from "../../core/db";
import { canAccessJob } from "../jobs";

// Guards the cross-tenant IDOR fix: a job may only be read/cancelled by its
// owning project. Runs each assertion inside a project request-context.
const within = (projectId: string, fn: () => boolean) =>
  requestProjectIdStorage.run(projectId, fn);

describe("canAccessJob (jobs tenant isolation)", () => {
  test("allows access to a job owned by the current project", () => {
    expect(within("proj_a", () => canAccessJob({ projectId: "proj_a" }))).toBe(true);
  });

  test("blocks access to a job owned by a different project", () => {
    expect(within("proj_a", () => canAccessJob({ projectId: "proj_b" }))).toBe(false);
  });

  test("allows jobs without a projectId (legacy / compat)", () => {
    expect(within("proj_a", () => canAccessJob({}))).toBe(true);
  });
});
