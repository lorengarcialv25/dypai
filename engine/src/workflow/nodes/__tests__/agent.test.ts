import { describe, it, expect } from "bun:test";
import { AIAgentNode } from "../ai/agent";

describe("AI Agent Node", () => {
  describe("validation", () => {
    it("accepts valid agent params", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "Genera un resumen.",
        model: "gpt-4o",
        temperature: 0.7,
        max_iterations: 5,
      });

      expect(issues).toEqual([]);
    });

    it("rejects whitespace-only prompt", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "   ",
        model: "gpt-4o",
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "parameter_missing" }),
        ])
      );
    });

    it("rejects whitespace-only model", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "   ",
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "parameter_missing" }),
        ])
      );
    });

    it("rejects temperature out of range", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        temperature: 3,
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ])
      );
    });

    it("rejects non-integer max_iterations", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        max_iterations: 2.5,
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ])
      );
    });

    it("rejects non-uuid credential_id", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        credential_id: "openai-credential",
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ])
      );
    });

    it("rejects obvious provider-model mismatch", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "claude-sonnet-4-5",
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ])
      );
    });

    it("accepts valid tool_timeout", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        tool_timeout: 60,
      });

      expect(issues).toEqual([]);
    });

    it("rejects tool_timeout out of range", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        tool_timeout: 500,
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ])
      );
    });

    it("accepts empty tool_ids", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        tool_ids: [],
      });

      expect(issues).toEqual([]);
    });

    it("allows placeholder in prompt", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "${input.message}",
        model: "gpt-4o",
      });

      expect(issues).toEqual([]);
    });

    it("allows placeholder in model", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "${input.model}",
      });

      expect(issues).toEqual([]);
    });

    it("accepts DYPAI Managed OpenRouter model ids", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
      });

      expect(issues).toEqual([]);
    });

    it("accepts DYPAI Managed without a pinned OpenRouter model (engine resolves the default)", () => {
      // A non-OpenRouter value (or unset) is no longer a validation error: the
      // managed model is a platform decision and the engine resolves the
      // platform default (AI_DEFAULT_MODEL) at runtime.
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "gpt-4o-mini",
      });

      expect(issues ?? []).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ])
      );
    });

    it("allows web_search on BYOK providers", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        web_search: true,
        web_search_max_results: 10,
      });

      expect(issues).toEqual([]);
    });

    it("accepts legacy server_tools web_search on BYOK (routes to built-in)", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        server_tools: ["web_search"],
      });

      expect(issues).toEqual([]);
    });

    it("rejects non-web server_tools on BYOK providers", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        server_tools: ["datetime"],
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            error: "invalid_parameter",
            detail: "Las OpenRouter server tools solo están disponibles en DYPAI Managed.",
          }),
        ]),
      );
    });

    it("rejects invalid temporal timezones", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openai",
        prompt: "hola",
        model: "gpt-4o",
        temporal_timezone: "Not/A_Timezone",
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ]),
      );
    });

    it("accepts managed server_tools without web search entries", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
        server_tools: ["datetime"],
      });

      expect(issues).toEqual([]);
    });

    it("accepts web_search toggle with engine and max_results", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
        web_search: true,
        web_search_engine: "perplexity",
        web_search_max_results: 10,
      });

      expect(issues).toEqual([]);
    });

    it("accepts legacy server_tools web_search with engine params", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
        server_tools: ["web_search"],
        web_search_engine: "perplexity",
        web_search_max_results: 10,
      });

      expect(issues).toEqual([]);
    });

    it("rejects an invalid web_search_engine when web search enabled", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
        web_search: true,
        web_search_engine: "brave",
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ]),
      );
    });

    it("rejects web_search_max_results out of range", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
        web_search: true,
        web_search_max_results: 999,
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ error: "invalid_parameter" }),
        ]),
      );
    });

    it("accepts knowledge tables alone", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
        knowledge: ["platos", "ejercicios"],
      });

      expect(issues).toEqual([]);
    });

    it("rejects knowledge combined with output_schema", () => {
      const issues = AIAgentNode.validate?.({
        provider: "openrouter",
        prompt: "hola",
        model: "openai/gpt-4o-mini",
        knowledge: ["platos"],
        output_schema: {
          type: "object",
          properties: { answer: { type: "string" } },
        },
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            error: "invalid_parameter",
            detail: "'knowledge' usa tools y no se puede combinar con 'output_schema'.",
          }),
        ]),
      );
    });
  });
});
