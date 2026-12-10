import { describe, expect, it } from "bun:test";
import { CodeSandboxError, executeCodeBlock } from "../sandbox";
import { ExpectationFailedError, describeRunFailure, isExpectationFailedError } from "../../workflow/expectations";

/**
 * DYP-266: en el camino EN PROCESO, `ctx.dypai.run` lanza el error tipado del
 * hijo dentro del vm. Si el código del usuario no lo captura, el nodo falla
 * como código de usuario con la causa estructurada; el padre nunca se
 * convierte en `expect_failed`. Si lo captura, ve `code === "EXPECT_FAILED"`.
 */
const childFailure = new ExpectationFailedError({
  passed: false,
  evaluated: 1,
  failures: [{ id: "queue_drained", message: "Reports still pending", reason: "predicate_false" }],
});

const context = (run: () => Promise<unknown>) => ({
  data: {},
  nodes: {},
  user: null,
  env: {},
  helpers: { dypai: { run } },
});

describe("in-process sandbox and a child's expectation failure", () => {
  it("lets user code catch the child's typed error", async () => {
    const result = await executeCodeBlock(
      `async function main(data, ctx) {
        try { await ctx.dypai.run("child", {}); } catch (error) {
          return { code: error.code, reason_code: error.reason_code, failures: error.expect_result.failures.map((f) => f.id) };
        }
      }`,
      context(async () => { throw childFailure; }),
    );
    expect(result.output).toEqual({ code: "EXPECT_FAILED", reason_code: "expect_failed", failures: ["queue_drained"] });
  });

  it("wraps an uncaught child failure as a node error with the cause, not as the parent's expectation", async () => {
    let thrown: unknown;
    try {
      await executeCodeBlock(
        `async function main(data, ctx) { return ctx.dypai.run("child", {}); }`,
        context(async () => { throw childFailure; }),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CodeSandboxError);
    expect((thrown as Error).message).toContain("Expectation 'queue_drained' failed");
    expect(isExpectationFailedError(thrown)).toBe(false);
    expect(describeRunFailure(thrown)).toEqual({
      error_detail: { cause: { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: childFailure.expect_result } },
    });
  });

  it("ordinary user errors carry no cause", async () => {
    let thrown: unknown;
    try {
      await executeCodeBlock(`async function main() { throw new Error("boom"); }`, context(async () => ({})));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CodeSandboxError);
    expect((thrown as { cause?: unknown }).cause).toBeUndefined();
    expect(describeRunFailure(thrown)).toEqual({});
  });
});
