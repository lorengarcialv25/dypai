import type { NodeExecutionContext } from "../../types";
import { evaluateLogicCondition } from "./condition";

export const BranchNode = {
  type: "branch",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context } = ctx;
    const mode = input.mode || "if_else";

    if (mode === "if_else") {
      // Igual que en el nodo `if`: la condición es JavaScript, así que el valor
      // se incrusta como literal.
      const condition = context.resolveExpressionPlaceholders(input.condition);
      const isTrue = evaluateLogicCondition(condition);

      return { condition: isTrue };
    }

    // Switch mode — supports both "switch_on" and "field" parameter names.
    // The step executor has ALREADY rendered this parameter. Rendering it again
    // would evaluate whatever the first pass produced — i.e. request data — as a
    // template (`${secrets.X}` sent by an anonymous caller would resolve).
    const switchValue = input.switch_on ?? input.field;
    return { switch: switchValue };
  },
};
