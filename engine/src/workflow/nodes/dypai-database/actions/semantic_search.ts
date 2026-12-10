import {makeVerticalAIFetch} from "../../../../core/vertical-ai-runtime";
import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { getSettings } from "../../../../core/config";
import { logger } from "../../../../core/logger";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const SemanticSearchInputSchema = z.object({
  schema_name: z.string().default("public"),
  table: z.string().optional(),
  table_name: z.string().optional(),
  search_query: z.string().optional(),
  // Back-compat for manually-authored raw node configs. Prefer search_query so
  // placeholders are template-resolved; SQL query uses renderMode=raw.
  query: z.string().optional(),
  filters: z.record(z.string(), z.any()).default({}),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
});

function normalizeIdentifier(value: unknown, field: string): string {
  const text = String(value || "").trim();
  if (!text) throw new Error(`${field} is required`);
  if (!IDENTIFIER_RE.test(text)) {
    throw new Error(`${field} must be a simple SQL identifier`);
  }
  return text;
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteTable(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function coerceTextArray(value: unknown, field: string): string[] {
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
      // Fall through to a single string value.
    }
    return [text];
  }
  throw new Error(`${field} must be a text array`);
}

function vectorLiteral(embedding: number[], expectedDimensions: number): string {
  if (embedding.length !== expectedDimensions) {
    throw new Error(`Embedding dimension mismatch: expected ${expectedDimensions}, got ${embedding.length}`);
  }
  return `[${embedding.map((value) => Number(value)).join(",")}]`;
}

function rowToMatchedText(row: Record<string, any>, meaningColumns: string[]): string {
  return meaningColumns
    .map((column) => {
      const value = row[column];
      if (value == null) return "";
      const text = String(value).trim();
      return text ? `${column}: ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

async function generateQueryEmbedding(
  text: string,
  model: string,
  dimensions: number,
  signal?: AbortSignal,
  ctx?: NodeExecutionContext,
): Promise<number[]> {
  const settings = getSettings();
  const apiKey = settings.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("DYPAI semantic search is not configured: missing OPENROUTER_API_KEY.");
  }

  const response = await makeVerticalAIFetch(ctx)(`${settings.OPENROUTER_BASE_URL.replace(/\/$/, "")}/embeddings`, {
    method: "POST",
    signal,
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": settings.OPENROUTER_SITE_URL,
      "X-Title": settings.OPENROUTER_APP_NAME,
    },
    body: JSON.stringify({
      model,
      input: [text],
      dimensions,
      encoding_format: "float",
      provider: { allow_fallbacks: true },
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    logger.warn(`[Semantic Search] OpenRouter embeddings failed (${response.status}): ${body.slice(0, 250)}`);
    throw new Error("Could not generate semantic search embedding.");
  }

  const payload: any = await response.json();
  const vector = payload?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length !== dimensions) {
    throw new Error("OpenRouter returned an invalid semantic search embedding.");
  }
  return vector.map((value: unknown) => Number(value));
}

function buildFilterClause(
  filters: Record<string, any>,
  allowedColumns: string[],
  startParam: number,
): { clause: string; values: any[] } {
  const allowed = new Set(allowedColumns);
  const clauses: string[] = [];
  const values: any[] = [];
  let param = startParam;

  for (const [rawColumn, rawValue] of Object.entries(filters || {})) {
    const column = normalizeIdentifier(rawColumn, "filters");
    if (!allowed.has(column)) {
      throw new Error(
        `Filter column '${column}' is not enabled for semantic search. ` +
        "Add it to filter_columns with manage_table_semantics(operation:'enable')."
      );
    }

    const qcolumn = `t.${quoteIdent(column)}`;
    if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
      for (const [rawOp, value] of Object.entries(rawValue)) {
        const op = rawOp.toLowerCase();
        if (op === "eq") {
          clauses.push(`${qcolumn} = $${param++}`);
          values.push(value);
        } else if (op === "gte") {
          clauses.push(`${qcolumn} >= $${param++}`);
          values.push(value);
        } else if (op === "lte") {
          clauses.push(`${qcolumn} <= $${param++}`);
          values.push(value);
        } else if (op === "in") {
          if (!Array.isArray(value) || value.length === 0) {
            throw new Error(`filters.${column}.in must be a non-empty array`);
          }
          const placeholders: string[] = [];
          for (const item of value) {
            placeholders.push(`$${param++}`);
            values.push(item);
          }
          clauses.push(`${qcolumn} IN (${placeholders.join(", ")})`);
        } else {
          throw new Error(`Unsupported semantic search filter operator for '${column}': ${rawOp}`);
        }
      }
    } else {
      clauses.push(`${qcolumn} = $${param++}`);
      values.push(rawValue);
    }
  }

  return {
    clause: clauses.length ? ` AND ${clauses.join(" AND ")}` : "",
    values,
  };
}

export const DypaiDatabaseSemanticSearchNode = {
  type: "semantic_search",
  displayName: "Semantic Search",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql, abortSignal } = ctx;
    const validated = SemanticSearchInputSchema.parse(input);
    const schema = normalizeIdentifier(validated.schema_name, "schema_name");
    if (schema !== "public") {
      throw new Error("Semantic search is only allowed for public.* app tables.");
    }
    const table = normalizeIdentifier(validated.table ?? validated.table_name, "table");
    const queryText = String(validated.search_query ?? validated.query ?? "").trim();
    if (!queryText) {
      throw new Error("semantic_search: search_query is required.");
    }

    const [indexRow] = await sql.unsafe(
      `
      SELECT *
      FROM system.semantic_indexes
      WHERE schema_name = $1
        AND table_name = $2
        AND status <> 'disabled'
      LIMIT 1
      `,
      [schema, table],
    );
    if (!indexRow) {
      throw new Error(
        `Semantic search is not enabled for ${schema}.${table}. ` +
        "Enable it first with manage_table_semantics(operation:'enable')."
      );
    }

    const embeddingColumn = normalizeIdentifier(indexRow.embedding_column || "embedding", "embedding_column");
    const meaningColumns = coerceTextArray(indexRow.meaning_columns, "meaning_columns");
    const filterColumns = coerceTextArray(indexRow.filter_columns, "filter_columns");
    const dimensions = Number(indexRow.embedding_dimensions || 768);
    const model = String(indexRow.embedding_model || "openai/text-embedding-3-large");

    const columnRows = await sql.unsafe(
      `
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = $1
        AND table_name = $2
      ORDER BY ordinal_position
      `,
      [schema, table],
    );
    const columns = columnRows
      .map((row: any) => String(row.column_name || ""))
      .filter((column: string) => column && column !== embeddingColumn);
    if (columns.length === 0) {
      throw new Error(`Table ${schema}.${table} has no searchable return columns.`);
    }

    const embedding = await generateQueryEmbedding(queryText, model, dimensions, abortSignal, ctx);
    const vector = vectorLiteral(embedding, dimensions);
    const filters = buildFilterClause(validated.filters, filterColumns, 2);
    const rowJson = columns
      .flatMap((column: string) => [quoteLiteral(column), `t.${quoteIdent(column)}`])
      .join(", ");
    const qtable = quoteTable(schema, table);
    const qembedding = `t.${quoteIdent(embeddingColumn)}`;
    const limitParam = filters.values.length + 2;

    const rows = await sql.unsafe(
      `
      SELECT
        jsonb_build_object(${rowJson}) AS row,
        1 - (${qembedding} <=> $1::vector) AS similarity,
        (${qembedding} <=> $1::vector) AS distance
      FROM ${qtable} t
      WHERE ${qembedding} IS NOT NULL
      ${filters.clause}
      ORDER BY ${qembedding} <=> $1::vector
      LIMIT $${limitParam}
      `,
      [vector, ...filters.values, validated.limit],
    );

    const matches = rows.map((row: any) => {
      const rowData = row.row && typeof row.row === "object" ? row.row : {};
      return {
        score: row.similarity == null ? null : Number(row.similarity),
        distance: row.distance == null ? null : Number(row.distance),
        row: rowData,
        matched_text: rowToMatchedText(rowData, meaningColumns),
      };
    });

    return {
      ok: true,
      operation: "semantic_search",
      table,
      query: queryText,
      results_count: matches.length,
      matches,
      semantic_index: {
        table,
        embedding_column: embeddingColumn,
        meaning_columns: meaningColumns,
        filter_columns: filterColumns,
        embedding_model: model,
        embedding_dimensions: dimensions,
        status: indexRow.status,
      },
    };
  },
};
