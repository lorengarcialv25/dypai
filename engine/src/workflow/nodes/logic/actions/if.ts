import type { NodeExecutionContext } from "../../types";
import { WorkflowUtils } from "../../../utils";
import { evaluateLogicCondition } from "./condition";

export const IfNode = {
  type: "if",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context } = ctx;
    const mode = input.mode || "expression";
    let isTrue = false;

    if (mode === "builder" && input.conditions) {
      isTrue = WorkflowUtils.evaluateConditions(
        input.conditions,
        input.combine || "all",
        context
      );
    } else {
      // Contexto de EXPRESIÓN: los valores entran como literales JS, no como
      // texto. Con texto plano, un valor tipo "a/b.png" rompía el parseo y el
      // evaluador (que falla cerrado) devolvía false sin avisar.
      const condition = context.resolveExpressionPlaceholders(input.condition);
      isTrue = evaluateLogicCondition(condition);
    }

    return { condition: isTrue };
  },
};
