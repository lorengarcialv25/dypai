import { describe, it, expect, mock, afterAll } from "bun:test";
import type { ToolEndpoint } from "../ai/tools";

// `mock.module` es global al proceso y sobrevive al fichero: sin restaurarlo,
// todo test que corra DESPUÉS ve `isDraftMode() === true` y se va por la rama
// draft. El orden de ficheros lo decide el sistema de ficheros del runner, así
// que la suite entera pasaba o fallaba a suertes. Copiamos los módulos reales
// antes de pisarlos y los reponemos al terminar.
const realCurrentProject = { ...(await import("../../../core/current-project")) };
const realDraftOverlay = { ...(await import("../../../core/draft-overlay")) };

const draftTool: ToolEndpoint = {
  id: "draft:tool-1",
  name: "buscar_citas",
  description: "Busca citas en modo draft.",
  tool_description: "Busca citas pendientes usando la version draft.",
  input: {
    type: "object",
    properties: {
      patient_name: { type: "string", description: "Patient name" },
    },
    required: ["patient_name"],
  },
  workflow_code: { nodes: [{ id: "draft-node" }], edges: [] },
  is_active: true,
};

const resolveEndpointByNameOrIdWithDrafts = mock(async (toolId: string) => {
  return toolId === "buscar_citas" ? { ...draftTool, is_tool: true } : null;
});

mock.module("../../../core/current-project", () => ({
  isDraftMode: () => true,
  currentProjectId: () => "project-1",
  currentJwtSecret: () => "test-secret",
  currentEncryptionKey: () => "test-encryption-key",
  currentProjectApiKey: () => "test-api-key",
  currentStorageServiceRoleKey: () => "test-storage-key",
  currentEngineBaseUrl: () => "http://localhost:8000",
}));

mock.module("../../../core/draft-overlay", () => ({
  resolveEndpointByNameOrIdWithDrafts,
}));

afterAll(() => {
  mock.module("../../../core/current-project", () => realCurrentProject);
  mock.module("../../../core/draft-overlay", () => realDraftOverlay);
});

const makeMockCtx = () => ({
  input: {},
  credentials: {},
  sql: mock(() => Promise.resolve([])) as any,
  context: {
    initialData: {},
    currentUser: { id: "test-user", workflow_id: "parent-wf" },
  } as any,
  step: { id: "agent_1", node_type: "agent" },
});

describe("AI Agent tools in draft mode", () => {
  it("resolves tool endpoints through the draft overlay", async () => {
    const { resolveToolEndpoints } = await import("../ai/tools");
    const ctx = makeMockCtx();

    const { endpoints, definitions } = await resolveToolEndpoints(["buscar_citas"], ctx);

    expect(resolveEndpointByNameOrIdWithDrafts).toHaveBeenCalledWith("buscar_citas");
    expect(ctx.sql).not.toHaveBeenCalled();
    expect(endpoints.get("buscar_citas")?.id).toBe("draft:tool-1");
    expect(endpoints.get("buscar_citas")?.workflow_code).toEqual(draftTool.workflow_code);
    expect(definitions).toHaveLength(1);
    expect(definitions[0].function.name).toBe("buscar_citas");
    expect(definitions[0].function.description).toBe("Busca citas pendientes usando la version draft.");
    expect(definitions[0].function.parameters.required).toEqual(["patient_name"]);
  });
});
