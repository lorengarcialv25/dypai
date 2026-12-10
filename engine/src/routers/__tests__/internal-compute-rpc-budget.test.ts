import { describe, expect, test } from "bun:test";
import { budgetExhaustedBody } from "../internal-compute-rpc";

describe("Compute RPC budget exhausted response", () => {
  test("carries the stable code, helper, limit and consumed usage", () => {
    expect(budgetExhaustedBody("http", { limit: 10, used: 10 })).toEqual({
      error: "Compute RPC http budget exhausted",
      code: "BUDGET_EXHAUSTED",
      helper: "http",
      limit: 10,
      used: 10,
    });
  });

  test("keeps the historical text old artifacts surface", () => {
    expect(budgetExhaustedBody("dypai", { limit: 5, used: 6 }).error)
      .toBe("Compute RPC dypai budget exhausted");
  });
});
