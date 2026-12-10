import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { mockContext } from "./helpers";

process.env.OPENROUTER_API_KEY = "test-openrouter-key";
process.env.OPENROUTER_BASE_URL = "https://openrouter.test/api/v1";
process.env.OPENROUTER_SITE_URL = "https://dypai.test";
process.env.OPENROUTER_APP_NAME = "DYPAI Test";

let DypaiDatabaseNode: any;
let DypaiDatabaseSemanticSearchNode: any;
let runtimeConfig: Record<string, any>;
let originalOpenRouterConfig: Record<string, any>;

beforeAll(async () => {
  ({ config: runtimeConfig } = await import("../../../core/config"));
  originalOpenRouterConfig = {
    OPENROUTER_API_KEY: runtimeConfig.OPENROUTER_API_KEY,
    OPENROUTER_BASE_URL: runtimeConfig.OPENROUTER_BASE_URL,
    OPENROUTER_SITE_URL: runtimeConfig.OPENROUTER_SITE_URL,
    OPENROUTER_APP_NAME: runtimeConfig.OPENROUTER_APP_NAME,
  };
  Object.assign(runtimeConfig, {
    OPENROUTER_API_KEY: "test-openrouter-key",
    OPENROUTER_BASE_URL: "https://openrouter.test/api/v1",
    OPENROUTER_SITE_URL: "https://dypai.test",
    OPENROUTER_APP_NAME: "DYPAI Test",
  });
  ({ DypaiDatabaseNode } = await import("../dypai-database"));
  ({ DypaiDatabaseSemanticSearchNode } = await import("../dypai-database/actions/semantic_search"));
});

afterAll(() => {
  Object.assign(runtimeConfig, originalOpenRouterConfig);
});

afterEach(() => {
  (globalThis.fetch as any)?.mockRestore?.();
});

function vector(size = 768): number[] {
  return Array.from({ length: size }, (_, index) => index / size);
}

describe("dypai_database semantic_search", () => {
  it("validates required table and search_query", () => {
    const issues = DypaiDatabaseNode.validate?.({
      operation: "semantic_search",
    });

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ error: "parameter_missing", detail: expect.stringContaining("table_name") }),
        expect.objectContaining({ error: "parameter_missing", detail: expect.stringContaining("search_query") }),
      ]),
    );
  });

  it("searches an enabled semantic table and returns matches", async () => {
    const unsafeCalls: Array<{ query: string; params: unknown[] }> = [];
    const fakeSql = {
      unsafe: async (query: string, params: unknown[]) => {
        unsafeCalls.push({ query, params });
        if (query.includes("system.semantic_indexes")) {
          return [{
            schema_name: "public",
            table_name: "student_chunks",
            embedding_column: "embedding",
            meaning_columns: ["title", "content"],
            filter_columns: ["student_id", "section"],
            embedding_model: "openai/text-embedding-3-large",
            embedding_dimensions: 768,
            status: "ready",
          }];
        }
        if (query.includes("information_schema.columns")) {
          return [
            { column_name: "id" },
            { column_name: "student_id" },
            { column_name: "title" },
            { column_name: "content" },
            { column_name: "embedding" },
          ];
        }
        if (query.includes("ORDER BY")) {
          expect(query).toContain('"public"."student_chunks"');
          expect(query).toContain('t."student_id" = $2');
          expect(query).toContain("LIMIT $3");
          expect(params[1]).toBe("stu_1");
          expect(params[2]).toBe(3);
          return [{
            row: {
              id: "chunk_1",
              student_id: "stu_1",
              title: "Resumen ejecutivo",
              content: "El proyecto vende comida saludable.",
            },
            similarity: 0.91,
            distance: 0.09,
          }];
        }
        throw new Error(`Unexpected SQL: ${query}`);
      },
    };

    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe("openai/text-embedding-3-large");
      expect(body.input).toEqual(["rellenar resumen del plan de empresa"]);
      expect(body.dimensions).toBe(768);
      return new Response(JSON.stringify({ data: [{ embedding: vector() }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;

    const ctx = mockContext({
      table_name: "student_chunks",
      search_query: "rellenar resumen del plan de empresa",
      filters: { student_id: "stu_1" },
      limit: 3,
    });
    ctx.sql = fakeSql as any;

    const result = await DypaiDatabaseSemanticSearchNode.run(ctx);

    expect(result.ok).toBe(true);
    expect(result.results_count).toBe(1);
    expect(result.matches[0]).toMatchObject({
      score: 0.91,
      row: { id: "chunk_1", student_id: "stu_1" },
    });
    expect(result.matches[0].matched_text).toContain("title: Resumen ejecutivo");
    expect(unsafeCalls).toHaveLength(3);
  });

  it("rejects filters that were not enabled", async () => {
    const fakeSql = {
      unsafe: async (query: string) => {
        if (query.includes("system.semantic_indexes")) {
          return [{
            embedding_column: "embedding",
            meaning_columns: ["content"],
            filter_columns: ["student_id"],
            embedding_model: "openai/text-embedding-3-large",
            embedding_dimensions: 768,
            status: "ready",
          }];
        }
        if (query.includes("information_schema.columns")) {
          return [{ column_name: "id" }, { column_name: "content" }, { column_name: "embedding" }];
        }
        return [];
      },
    };

    globalThis.fetch = mock(async () => new Response(JSON.stringify({ data: [{ embedding: vector() }] }))) as any;

    const ctx = mockContext({
      table_name: "student_chunks",
      search_query: "marketing",
      filters: { private_notes: "x" },
    });
    ctx.sql = fakeSql as any;

    await expect(DypaiDatabaseSemanticSearchNode.run(ctx)).rejects.toThrow(/not enabled/);
  });
});
