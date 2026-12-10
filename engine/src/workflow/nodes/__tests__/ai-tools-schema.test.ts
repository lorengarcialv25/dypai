import { describe, expect, test } from "bun:test";
import { buildAITools } from "../ai/agent";

// Locks the fix: ai@6 reads tool.inputSchema (not .parameters). With the wrong
// key the model receives an empty schema and the LLM's args are never validated.
describe("buildAITools — AI SDK tool schema", () => {
  test("registers tools under inputSchema (ai@6), not parameters", () => {
    const definitions = [
      {
        function: {
          name: "createOrder",
          description: "Create an order",
          parameters: {
            type: "object",
            properties: { amount: { type: "number" } },
            required: ["amount"],
          },
        },
      },
    ];
    const endpoints = new Map<string, any>([["createOrder", { id: "ep_1", name: "createOrder" }]]);

    const tools = buildAITools(endpoints, definitions as any, {} as any, 30);

    expect(tools.createOrder).toBeDefined();
    expect(tools.createOrder.inputSchema).toBeDefined();
    expect(tools.createOrder.parameters).toBeUndefined();
    expect(typeof tools.createOrder.execute).toBe("function");
  });

  test("skips tool definitions without a matching endpoint", () => {
    const definitions = [
      { function: { name: "ghost", description: "no endpoint", parameters: { type: "object", properties: {} } } },
    ];
    const tools = buildAITools(new Map<string, any>(), definitions as any, {} as any, 30);
    expect(tools.ghost).toBeUndefined();
  });
});
