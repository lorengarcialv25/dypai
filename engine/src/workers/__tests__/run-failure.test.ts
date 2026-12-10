import { describe, expect, it } from "bun:test";
import { ExpectationFailedError, isExpectationFailedError, isExpectationPreflightError, prepareExpectations } from "../../workflow/expectations";
import { executeCodeBlock } from "../../core/sandbox";
import { JobCancelledError, JobTimeoutError, classifyJobFailure, describeJobFailure, jobResultError } from "../run-failure";

const expectResult = {
  passed: false,
  evaluated: 1,
  failures: [{ id: "queue_drained", message: "Reports still pending", reason: "predicate_false" as const }],
};

describe("run-failure helpers (DYP-266)", () => {
  it("keeps preflight refusals distinct across a serialized job result", () => {
    for (const mode of ["reject", "enforce"] as const) {
      try { prepareExpectations({ expectations: { version: 99 } }, mode); }
      catch (error: any) {
        const rebuilt = jobResultError(JSON.parse(JSON.stringify({ error: error.message, ...describeJobFailure(error) })));
        expect(isExpectationPreflightError(rebuilt)).toBe(true);
        expect(isExpectationFailedError(rebuilt)).toBe(false);
        expect((rebuilt as any).code).toBe(mode === "reject" ? "EXPECT_RUNTIME_REJECTED" : "EXPECT_DEFINITION_INVALID");
      }
    }
  });

  it("keeps uncaught child failures failed regardless of text and preserves the cause roundtrip", async () => {
    for (const message of ["Reports still pending", "timeout backlog", "cancelled backlog"]) {
      let thrown: any;
      const child = new ExpectationFailedError({ ...expectResult, failures: [{ ...expectResult.failures[0]!, message }] });
      try {
        await executeCodeBlock('async function main(data, ctx) { return ctx.dypai.run("child", {}); }', {
          data: {}, nodes: {}, user: null, env: {}, helpers: { dypai: { run: async () => { throw child; } } },
        });
      } catch (error) { thrown = error; }
      expect(thrown.name).toBe("CodeSandboxError");
      expect(classifyJobFailure(thrown)).toBe("failed");
      const rebuilt = jobResultError(JSON.parse(JSON.stringify({ error: thrown.message, ...describeJobFailure(thrown) })));
      expect(classifyJobFailure(rebuilt)).toBe("failed");
      expect(rebuilt.cause).toEqual(thrown.cause);
      expect(isExpectationFailedError(rebuilt)).toBe(false);
    }
  });
  it("describes an expectation failure in the camelCase shape jobs use", () => {
    const error = new ExpectationFailedError(expectResult);
    expect(describeJobFailure(error)).toEqual({
      reasonCode: "expect_failed",
      errorDetail: { expect_result: expectResult },
    });
    expect(describeJobFailure(new Error("boom"))).toEqual({});
  });

  it("rebuilds the typed error from a serialized job result", () => {
    const rebuilt = jobResultError({
      error: "Expectation 'queue_drained' failed: Reports still pending",
      reasonCode: "expect_failed",
      errorDetail: { expect_result: JSON.parse(JSON.stringify(expectResult)) },
    });
    expect(isExpectationFailedError(rebuilt)).toBe(true);
    expect(rebuilt.message).toBe("Expectation 'queue_drained' failed: Reports still pending");
    expect((rebuilt as ExpectationFailedError).expect_result.failures[0]?.id).toBe("queue_drained");
  });

  it("falls back to a plain error for ordinary failures and malformed details", () => {
    expect(isExpectationFailedError(jobResultError({ error: "boom" }))).toBe(false);
    expect(jobResultError({}).message).toBe("Job failed");
    expect(isExpectationFailedError(jobResultError({ error: "x", reasonCode: "expect_failed" }))).toBe(false);
    expect(isExpectationFailedError(jobResultError({ error: "x", reasonCode: "expect_failed", errorDetail: { expect_result: "nope" } }))).toBe(false);
  });

  it("classifies typed errors first: an expectation named 'timeout' or 'cancelled' is still a failed job", () => {
    const timeoutNamed = new ExpectationFailedError({
      passed: false,
      evaluated: 1,
      failures: [{ id: "sync_timeout", message: "provider timeout: nothing was cancelled", reason: "predicate_false" }],
    });
    expect(timeoutNamed.message).toContain("timeout");
    expect(timeoutNamed.message).toContain("cancelled");
    expect(classifyJobFailure(timeoutNamed)).toBe("failed");

    expect(classifyJobFailure(new JobCancelledError())).toBe("cancelled");
    expect(classifyJobFailure(Object.assign(new Error("x"), { name: "AbortError" }))).toBe("cancelled");
    expect(classifyJobFailure(new JobTimeoutError())).toBe("timeout");
    expect(classifyJobFailure(Object.assign(new Error("Workflow excedió el tiempo"), { name: "WorkflowTimeoutError" }))).toBe("timeout");
    // Untyped errors keep the historical message heuristic.
    expect(classifyJobFailure(new Error("Job cancelled"))).toBe("cancelled");
    expect(classifyJobFailure(new Error("upstream timeout"))).toBe("timeout");
    expect(classifyJobFailure(new Error("boom"))).toBe("failed");
    expect(classifyJobFailure("string error")).toBe("failed");
  });
});
