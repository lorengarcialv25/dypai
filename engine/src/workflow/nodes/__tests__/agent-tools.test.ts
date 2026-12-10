import { describe, it, expect, mock } from "bun:test";
import { resolveToolEndpoints, executeToolWorkflow } from "../ai/tools";
import type { ToolEndpoint } from "../ai/tools";

// Mock SQL que devuelve tool endpoints
const mockToolEndpoints: ToolEndpoint[] = [
  {
    id: "tool-1",
    name: "cobrar_cliente",
    description: "Cobra un importe a un cliente via Stripe.",
    tool_description: "Cobra un importe en EUR. Requiere email y monto.",
    input: {
      type: "object",
      properties: {
        customer_email: { type: "string", description: "Email del cliente" },
        amount: { type: "number", description: "Importe en euros" },
      },
      required: ["customer_email", "amount"],
    },
    workflow_code: { nodes: [], edges: [] },
    is_active: true,
  },
  {
    id: "tool-2",
    name: "buscar_producto",
    description: "Busca un producto por SKU en la base de datos.",
    tool_description: null,
    input: {
      type: "object",
      properties: {
        sku: { type: "string", description: "SKU del producto" },
      },
      required: ["sku"],
    },
    workflow_code: { nodes: [], edges: [] },
    is_active: true,
  },
];

const makeMockCtx = (sqlResult: any[] = []) => ({
  input: {},
  credentials: {},
  sql: mock(() => Promise.resolve(sqlResult)) as any,
  context: {
    initialData: {},
    currentUser: { id: "test-user", workflow_id: "parent-wf" },
  } as any,
  step: { id: "agent_1", node_type: "agent" },
});

describe("AI Agent tools (workflow-based)", () => {
  describe("resolveToolEndpoints", () => {
    it("returns empty when no tool_ids provided", async () => {
      const ctx = makeMockCtx();
      const { endpoints, definitions } = await resolveToolEndpoints([], ctx);

      expect(endpoints.size).toBe(0);
      expect(definitions).toEqual([]);
    });

    it("resolves tool endpoints and builds function definitions", async () => {
      const ctx = makeMockCtx(mockToolEndpoints);
      const { endpoints, definitions } = await resolveToolEndpoints(
        ["tool-1", "tool-2"],
        ctx
      );

      expect(endpoints.size).toBe(2);
      expect(endpoints.has("cobrar_cliente")).toBe(true);
      expect(endpoints.has("buscar_producto")).toBe(true);

      expect(definitions).toHaveLength(2);

      const cobrar = definitions.find((d) => d.function.name === "cobrar_cliente");
      expect(cobrar).toBeDefined();
      // tool_description takes priority over description
      expect(cobrar!.function.description).toBe("Cobra un importe en EUR. Requiere email y monto.");
      expect(cobrar!.function.parameters.properties).toHaveProperty("customer_email");
      expect(cobrar!.function.parameters.properties).toHaveProperty("amount");
      expect(cobrar!.function.parameters.required).toEqual(["customer_email", "amount"]);
    });

    it("falls back to description when tool_description is null", async () => {
      const ctx = makeMockCtx(mockToolEndpoints);
      const { definitions } = await resolveToolEndpoints(["tool-2"], ctx);

      const buscar = definitions.find((d) => d.function.name === "buscar_producto");
      expect(buscar!.function.description).toBe("Busca un producto por SKU en la base de datos.");
    });

    it("includes tool endpoints with no input schema (no-arg tools)", async () => {
      const noInputTool: ToolEndpoint[] = [
        {
          id: "tool-3",
          name: "ping",
          description: "Hace un ping de salud.",
          tool_description: null,
          input: null,
          workflow_code: { nodes: [], edges: [] },
          is_active: true,
        },
      ];
      const ctx = makeMockCtx(noInputTool);
      const { endpoints, definitions } = await resolveToolEndpoints(["tool-3"], ctx);

      // Tools without properties are still included (agent can call them with no args)
      expect(definitions).toHaveLength(1);
      expect(endpoints.size).toBe(1);
      expect(definitions[0].function.parameters.properties).toEqual({});
    });

    it("skips empty required array to avoid Gemini errors", async () => {
      const toolWithEmptyRequired: ToolEndpoint[] = [
        {
          id: "tool-4",
          name: "optional_search",
          description: "Search with optional params",
          tool_description: null,
          input: {
            type: "object",
            properties: { query: { type: "string" } },
            required: [],
          },
          workflow_code: { nodes: [], edges: [] },
          is_active: true,
        },
      ];
      const ctx = makeMockCtx(toolWithEmptyRequired);
      const { definitions } = await resolveToolEndpoints(["tool-4"], ctx);

      expect(definitions).toHaveLength(1);
      // required: [] should NOT be included in the schema
      expect(definitions[0].function.parameters.required).toBeUndefined();
    });
  });
});
