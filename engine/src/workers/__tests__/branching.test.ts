import { beforeEach, describe, expect, mock, test } from "bun:test";

const executed: string[] = [];

mock.module("../../workflow/stepExecutor", () => ({
  stepExecutor: {
    executeStep: async (step: { id: string; node_type: string; parameters: Record<string, unknown> }) => {
      executed.push(step.id);
      if (step.node_type === "logic" && step.parameters.operation === "branch") {
        const condition = step.parameters.condition;
        if (condition === "false") return { condition: false };
        if (condition === "true") return { condition: true };
        return { condition: false };
      }
      if (step.node_type === "logic" && step.parameters.operation === "return_response") {
        return {
          __workflow_control__: "stop",
          response: step.parameters.response,
        };
      }
      if (step.node_type === "set_fields") {
        return { ok: true };
      }
      return { ok: true };
    },
  },
  summarizeResult: (result: unknown) => result,
}));

const { GraphScheduler } = await import("../../workflow/graphScheduler");
const { WorkflowContext } = await import("../../workflow/context");

describe("GraphScheduler branching", () => {
  beforeEach(() => {
    executed.length = 0;
  });

  test("executes only the false guard branch with source_handle", async () => {
    const graph = {
      nodes: [
        {
          id: "guard_1",
          node_type: "logic",
          parameters: {
            operation: "branch",
            mode: "if_else",
            condition: "false",
          },
        },
        {
          id: "fallback",
          node_type: "logic",
          parameters: {
            operation: "return_response",
            response: { ok: false, error: "invalid" },
          },
        },
        {
          id: "main",
          node_type: "set_fields",
          parameters: { operation: "compose", fields: { ok: "${vars.main.ok}" } },
          is_return: true,
        },
      ],
      edges: [
        { source: "guard_1", target: "fallback", source_handle: "false" },
        { source: "guard_1", target: "main", source_handle: "true" },
      ],
    };

    const context = new WorkflowContext({ amount: -1 }, { id: "user_1" }, { debug: true });
    context.currentUser.execution_id = "exec_test";
    const scheduler = new GraphScheduler(graph, context);
    const result = await scheduler.run();

    expect(result).toEqual({ ok: false, error: "invalid" });
    expect(executed).toEqual(["guard_1", "fallback"]);
    expect(executed).not.toContain("main");
  });

  test("executes only the true guard branch with source_handle", async () => {
    const graph = {
      nodes: [
        {
          id: "guard_1",
          node_type: "logic",
          parameters: {
            operation: "branch",
            mode: "if_else",
            condition: "true",
          },
        },
        {
          id: "fallback",
          node_type: "logic",
          parameters: {
            operation: "return_response",
            response: { ok: false, error: "invalid" },
          },
        },
        {
          id: "main",
          node_type: "set_fields",
          parameters: { operation: "compose", fields: { ok: "true" } },
          is_return: true,
        },
      ],
      edges: [
        { source: "guard_1", target: "fallback", source_handle: "false" },
        { source: "guard_1", target: "main", source_handle: "true" },
      ],
    };

    const context = new WorkflowContext({ amount: 10 }, { id: "user_1" });
    const scheduler = new GraphScheduler(graph, context);
    const result = await scheduler.run();

    expect(executed).toEqual(["guard_1", "main"]);
    expect(executed).not.toContain("fallback");
    expect(result).toEqual({ ok: true });
  });
});
