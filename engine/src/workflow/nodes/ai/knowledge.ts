import { jsonSchema } from "ai";
import type { NodeExecutionContext } from "../types";
import { DypaiDatabaseSemanticSearchNode } from "../dypai-database/actions/semantic_search";

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_KNOWLEDGE_LIMIT = 5;
const MAX_KNOWLEDGE_LIMIT = 20;

export function knowledgeToolName(table: string): string {
  return `knowledge_${table}`;
}

function parseStringList(value: unknown): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return [];
    if (text.startsWith("{") && text.endsWith("}")) {
      return text.slice(1, -1)
        .split(",")
        .map((part) => part.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
    }
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch {
      return text.split(",").map((entry) => entry.trim()).filter(Boolean);
    }
  }
  return [];
}

export function isValidKnowledgeTableName(table: unknown): table is string {
  return typeof table === "string" && IDENTIFIER_RE.test(table.trim());
}

export function normalizeKnowledgeTables(value: unknown): string[] {
  let raw: string[] = [];
  if (Array.isArray(value)) {
    raw = value.map((entry) => String(entry || "").trim()).filter(Boolean);
  } else if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        raw = parsed.map((entry) => String(entry || "").trim()).filter(Boolean);
      } else {
        raw = value.split(",").map((entry) => entry.trim()).filter(Boolean);
      }
    } catch {
      raw = value.split(",").map((entry) => entry.trim()).filter(Boolean);
    }
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (!isValidKnowledgeTableName(entry) || seen.has(entry)) continue;
    seen.add(entry);
    normalized.push(entry);
  }
  return normalized;
}

export function buildKnowledgeToolDescription(table: string, meaningColumns: string[]): string {
  const columnsText = meaningColumns.length > 0
    ? meaningColumns.join(", ")
    : "columnas de significado de la tabla";
  return (
    `Busca en la base de conocimiento '${table}' por significado. ` +
    `Devuelve filas relevantes con matched_text, score y row. ` +
    `Columnas indexadas: ${columnsText}.`
  );
}

export function buildKnowledgeInputSchema() {
  return {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Consulta en lenguaje natural para buscar filas relevantes por significado.",
      },
      limit: {
        type: "number",
        description: `Número máximo de resultados (1-${MAX_KNOWLEDGE_LIMIT}, default ${DEFAULT_KNOWLEDGE_LIMIT}).`,
      },
    },
    required: ["query"],
  };
}

function clampKnowledgeLimit(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_KNOWLEDGE_LIMIT;
  return Math.min(parsed, MAX_KNOWLEDGE_LIMIT);
}

export async function buildKnowledgeAITools(
  tables: string[],
  ctx: NodeExecutionContext,
  timeoutSeconds: number,
): Promise<{ tools: Record<string, any>; missing: string[] }> {
  if (tables.length === 0) {
    return { tools: {}, missing: [] };
  }
  if (!ctx.sql) {
    throw new Error("Knowledge tables require database access.");
  }

  const rows = await ctx.sql`
    SELECT table_name, meaning_columns, filter_columns
    FROM system.semantic_indexes
    WHERE schema_name = 'public'
      AND table_name = ANY(${tables})
      AND status <> 'disabled'
  `;

  const found = new Set<string>(
    rows.map((row: { table_name: string }) => String(row.table_name)),
  );
  const missing = tables.filter((table) => !found.has(table));
  const tools: Record<string, any> = {};

  for (const row of rows) {
    const table = String(row.table_name);
    const meaningColumns = parseStringList(row.meaning_columns);
    const toolName = knowledgeToolName(table);

    tools[toolName] = {
      description: buildKnowledgeToolDescription(table, meaningColumns),
      inputSchema: jsonSchema(buildKnowledgeInputSchema()),
      execute: async (args: Record<string, unknown>) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Tool '${toolName}' excedió el tiempo máximo (${timeoutSeconds}s).`)),
            timeoutSeconds * 1000,
          );
        });

        try {
          const result = await Promise.race([
            DypaiDatabaseSemanticSearchNode.run({
              ...ctx,
              input: {
                table,
                search_query: String(args.query || "").trim(),
                limit: clampKnowledgeLimit(args.limit),
              },
            }),
            timeoutPromise,
          ]);

          return {
            ok: true,
            tool: toolName,
            table,
            matches: (result as { matches?: unknown[] })?.matches ?? [],
          };
        } catch (error: any) {
          return { ok: false, tool: toolName, table, error: error.message };
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
    };
  }

  return { tools, missing };
}

export function knowledgeUnavailableError(missing: string[]): Error {
  return new Error(
    `Knowledge no disponible para: ${missing.join(", ")}. ` +
    "Habilitalo con manage_table_semantics(operation:'enable').",
  );
}
