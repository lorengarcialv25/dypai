import { describe, expect, it } from "bun:test";
import { BranchNode } from "../branch";
import { evaluateLogicCondition } from "../condition";
import { IfNode } from "../if";

function contextFor(condition: unknown) {
  return {
    input: { condition },
    context: {
      resolvePlaceholders: (value: unknown) => value,
      // Las condiciones se resuelven en contexto de expresión: los valores entran
      // como literales JS. Aquí no hay placeholders, así que pasa el texto tal cual.
      resolveExpressionPlaceholders: (value: unknown) => value,
    },
  } as any;
}

describe("logic condition evaluation", () => {
  it("evaluates JavaScript-like expressions through the expression sandbox", () => {
    expect(evaluateLogicCondition("2000 > 0 && 'eur'")).toBe(true);
    expect(evaluateLogicCondition("0")).toBe(false);
    expect(evaluateLogicCondition("2 < 1")).toBe(false);
  });

  it("fails closed for non-empty strings that are not valid expressions", () => {
    expect(evaluateLogicCondition("customer has pending invoices")).toBe(false);
  });

  it("blocks sandbox-denied property escapes instead of executing them", () => {
    expect(evaluateLogicCondition("this.constructor.constructor('return process')()")).toBe(false);
  });

  it("is used by the if node", async () => {
    await expect(IfNode.run(contextFor("1 + 1 === 2"))).resolves.toEqual({ condition: true });
    await expect(IfNode.run(contextFor("this.constructor.constructor('return process')()"))).resolves.toEqual({
      condition: false,
    });
  });

  it("is used by the branch node", async () => {
    await expect(BranchNode.run(contextFor("1 + 1 === 3"))).resolves.toEqual({ condition: false });
    await expect(BranchNode.run(contextFor("this.constructor.constructor('return process')()"))).resolves.toEqual({
      condition: false,
    });
  });
});
