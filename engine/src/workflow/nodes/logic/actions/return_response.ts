import type { NodeExecutionContext } from "../../types";

export const ReturnResponseNode = {
  type: "return_response",
  run: async (ctx: NodeExecutionContext) => {
    return {
      __workflow_control__: "stop",
      response: ctx.input.response
    };
  }
};
