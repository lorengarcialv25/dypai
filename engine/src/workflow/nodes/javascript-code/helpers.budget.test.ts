import { describe, expect, it } from "bun:test";
import { executeCodeBlock } from "../../../core/sandbox";
import { createSandboxHelpers, HelperBudgetExhaustedError } from "./helpers";

describe("helper budgets (in-process path)", () => {
  const helpersWithDbBudget = (limit: number) =>
    createSandboxHelpers(
      {
        sql: { unsafe: () => Promise.resolve([{ ok: true }]) } as any,
        storageClient: {} as any,
      },
      { db: limit },
    );

  it("serves calls up to the budget and throws on the next one", async () => {
    const helpers = helpersWithDbBudget(2);
    await (helpers.db.query as any)("SELECT 1");
    await (helpers.db.query as any)("SELECT 1");
    expect(() => (helpers.db.query as any)("SELECT 1")).toThrow(HelperBudgetExhaustedError);
  });

  it("exposes a stable machine-readable contract", () => {
    const helpers = helpersWithDbBudget(1);
    void (helpers.db.query as any)("SELECT 1");
    let caught: unknown;
    try {
      (helpers.db.query as any)("SELECT 1");
    } catch (error) {
      caught = error;
    }
    const err = caught as HelperBudgetExhaustedError;
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("HelperBudgetExhaustedError");
    expect(err.code).toBe("BUDGET_EXHAUSTED");
    expect(err.helper).toBe("db");
    expect(err.limit).toBe(1);
    expect(err.used).toBe(2);
  });

  it("keeps the historical message for existing callers", () => {
    const err = new HelperBudgetExhaustedError("http", 10, 11);
    expect(err.message).toBe(
      "Rate limit exceeded: http helper allows max 10 calls per execution (called 11 times). " +
      "Break your logic into multiple workflow steps if you need more.",
    );
  });

  it("keeps the fields visible to user code inside the legacy sandbox", async () => {
    const result = await executeCodeBlock(
      `async function main(data, { db }) {
        await db.query("SELECT 1");
        try {
          await db.query("SELECT 1");
        } catch (error) {
          return {
            name: error.name,
            code: error.code,
            helper: error.helper,
            limit: error.limit,
            used: error.used,
          };
        }
      }`,
      {
        data: {},
        input: {},
        nodes: {},
        user: null,
        env: {},
        helpers: helpersWithDbBudget(1),
      },
    );

    expect(result.output).toEqual({
      name: "HelperBudgetExhaustedError",
      code: "BUDGET_EXHAUSTED",
      helper: "db",
      limit: 1,
      used: 2,
    });
  });
});
