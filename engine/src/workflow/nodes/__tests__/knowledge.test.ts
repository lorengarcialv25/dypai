import { describe, it, expect } from "bun:test";
import {
  buildKnowledgeInputSchema,
  buildKnowledgeToolDescription,
  knowledgeToolName,
  knowledgeUnavailableError,
  normalizeKnowledgeTables,
} from "../ai/knowledge";

describe("knowledge helpers", () => {
  it("normalizes and deduplicates table names from arrays", () => {
    expect(normalizeKnowledgeTables(["platos", "ejercicios", "platos"])).toEqual([
      "platos",
      "ejercicios",
    ]);
  });

  it("parses CSV and JSON string lists", () => {
    expect(normalizeKnowledgeTables("platos, ejercicios")).toEqual(["platos", "ejercicios"]);
    expect(normalizeKnowledgeTables('["productos", "faqs"]')).toEqual(["productos", "faqs"]);
  });

  it("rejects invalid SQL identifiers", () => {
    expect(normalizeKnowledgeTables(["platos", "bad-name", "123"])).toEqual(["platos"]);
  });

  it("builds stable knowledge tool names", () => {
    expect(knowledgeToolName("platos")).toBe("knowledge_platos");
  });

  it("builds descriptive tool text with meaning columns", () => {
    const description = buildKnowledgeToolDescription("platos", ["nombre", "descripcion"]);
    expect(description).toContain("platos");
    expect(description).toContain("nombre, descripcion");
  });

  it("builds query-only input schema", () => {
    expect(buildKnowledgeInputSchema()).toEqual({
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Consulta en lenguaje natural para buscar filas relevantes por significado.",
        },
        limit: {
          type: "number",
          description: "Número máximo de resultados (1-20, default 5).",
        },
      },
      required: ["query"],
    });
  });

  it("formats unavailable table errors clearly", () => {
    expect(knowledgeUnavailableError(["platos", "faqs"]).message).toContain("platos, faqs");
    expect(knowledgeUnavailableError(["platos"]).message).toContain("manage_table_semantics");
  });
});
