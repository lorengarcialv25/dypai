import * as actions from "./actions";
import { StorageClient } from "../../../core/storage";
import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import {
  assertArchiveWithinLimits,
  FILE_FORMATS,
  FileExtractInputSchema,
  loadInputBytes,
  resolveFormat,
  unwrapCompressedFile,
  type FileExtractActionContext,
  type ResolvedFormat,
} from "./shared";
import { loadFileExtractLimits } from "./limits";

const extractActions = Object.entries(actions)
  .filter(([name, action]) => name.endsWith("Action") && typeof action === "object")
  .map(([_, action]) => action as { type: ResolvedFormat; run: (ctx: FileExtractActionContext) => Promise<unknown> });

const VALID_FORMATS = FILE_FORMATS.filter((format) => format !== "auto");

/**
 * Talla del proyecto de la petición en curso, para escalar los límites.
 *
 * Import en caliente y a prueba de fallos: `core/db` abre conexiones al
 * cargarse, y este nodo tiene que seguir funcionando (con los topes base) en
 * tests y en local, donde ese contexto no existe.
 */
async function currentPlanConfig(): Promise<{ capacity_weight?: number } | undefined> {
  try {
    const { requestConfigStorage } = await import("../../../core/db");
    return requestConfigStorage.getStore() as { capacity_weight?: number } | undefined;
  } catch {
    return undefined;
  }
}

export const FileExtractNode = defineNode({
  type: "file_extract",
  displayName: "Extract File Content",
  description:
    "Extract text, rows, tables, or HTML from PDF, DOCX, XLSX, CSV, and HTML files stored in DYPAI storage or passed inline as base64. "
    + "Gzipped files (.gz, such as Amazon SP-API reports) are decompressed automatically before the format is detected.",
  icon: "lucide:file-search",
  color: "#0f766e",
  version: "0.1.0",
  category: "Documents",

  parameters: [
    {
      name: "bucket",
      displayName: "Bucket",
      type: "string",
      default: "dypai-storage",
      visibility: "both",
    },
    {
      name: "file_path",
      displayName: "File Path",
      type: "string",
      description: "Storage path to the source file. Omit when using file_id or base64.",
      visibility: "both",
    },
    {
      name: "file_id",
      displayName: "File ID",
      type: "string",
      description: "Alternative to file_path for storage-backed files.",
      visibility: "both",
    },
    {
      name: "base64",
      displayName: "Base64",
      type: "string",
      description: "Optional inline file bytes (raw base64 or data URL). Gzipped content is decompressed automatically.",
      visibility: "both",
    },
    {
      name: "format",
      displayName: "Format",
      type: "options",
      // gzip no se elige aquí: es transporte, no formato. Un `.csv.gz` se abre
      // solo y este parámetro sigue describiendo lo de dentro.
      default: "auto",
      options: [
        { name: "Auto detect", value: "auto" },
        { name: "PDF", value: "pdf" },
        { name: "DOCX", value: "docx" },
        { name: "XLSX / ODS", value: "xlsx" },
        { name: "CSV / TSV", value: "csv" },
        { name: "HTML", value: "html" },
      ],
      visibility: "both",
    },
    {
      name: "max_chars",
      displayName: "Max Characters",
      type: "number",
      description: "Optional truncation limit for text/html output.",
      visibility: "both",
      displayOptions: { show: { format: ["auto", "pdf", "docx", "html"] } },
    },
    {
      name: "output",
      displayName: "Output",
      type: "options",
      default: "text",
      options: [
        { name: "Text", value: "text" },
        { name: "HTML", value: "html" },
        { name: "Tables", value: "tables" },
        { name: "Both", value: "both" },
      ],
      visibility: "both",
      displayOptions: { show: { format: ["auto", "docx", "html"] } },
    },
    {
      name: "delimiter",
      displayName: "Delimiter",
      type: "string",
      description: "CSV delimiter. Auto-detected when omitted.",
      visibility: "both",
      displayOptions: { show: { format: ["auto", "csv"] } },
    },
    {
      name: "has_header",
      displayName: "Has Header Row",
      type: "boolean",
      default: true,
      visibility: "both",
      displayOptions: { show: { format: ["auto", "csv"] } },
    },
    {
      name: "columns",
      displayName: "Columns",
      type: "json",
      description: "Optional explicit column names for CSV parsing.",
      default: [],
      visibility: "both",
      displayOptions: { show: { format: ["auto", "csv"] } },
    },
    {
      name: "sheet",
      displayName: "Sheet",
      type: "string",
      description: "Sheet name, 1-based index, or 'all'. Defaults to first sheet.",
      visibility: "both",
      displayOptions: { show: { format: ["auto", "xlsx"] } },
    },
    {
      name: "header_row",
      displayName: "Header Row",
      type: "number",
      default: 1,
      visibility: "both",
      displayOptions: { show: { format: ["auto", "xlsx"] } },
    },
    {
      name: "range",
      displayName: "Range",
      type: "string",
      description: "Optional Excel range (A1 notation).",
      visibility: "both",
      displayOptions: { show: { format: ["auto", "xlsx"] } },
    },
  ],

  input_schema: {
    type: "object",
    required: ["format"],
    additionalProperties: true,
    properties: {
      bucket: { type: "string", default: "dypai-storage" },
      file_path: { type: "string" },
      file_id: { type: "string" },
      base64: { type: "string" },
      format: { type: "string", enum: [...FILE_FORMATS], default: "auto" },
      max_chars: { type: "number" },
      output: { type: "string", enum: ["text", "html", "tables", "both"], default: "text" },
      delimiter: { type: "string" },
      has_header: { type: "boolean", default: true },
      columns: { type: "array", items: { type: "string" } },
      sheet: { oneOf: [{ type: "string" }, { type: "number" }] },
      header_row: { type: "number", default: 1 },
      range: { type: "string" },
    },
    anyOf: [
      { required: ["file_path"] },
      { required: ["file_id"] },
      { required: ["base64"] },
    ],
  },

  output_schema: {
    type: "object",
    properties: {
      status: { type: "string" },
      format: { type: "string", enum: VALID_FORMATS },
      filename: { type: "string" },
      mime_type: { type: "string" },
      size: { type: "number" },
      compression: { type: "string", enum: ["gzip"] },
      text: { type: "string" },
      html: { type: "string" },
      rows: { type: "array", items: { type: "object", additionalProperties: true } },
      sheets: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            rows: { type: "array", items: { type: "object", additionalProperties: true } },
            row_count: { type: "number" },
          },
        },
      },
      tables: { type: "array", items: { type: "array", items: { type: "array", items: { type: "string" } } } },
      metadata: { type: "object", additionalProperties: true },
      warnings: { type: "array", items: { type: "string" } },
    },
  },

  validate: (params: Record<string, unknown>) => {
    const issues: { error: string; detail: string }[] = [];
    const hasSource =
      Boolean(params.file_path && String(params.file_path).trim())
      || Boolean(params.file_id && String(params.file_id).trim())
      || Boolean(params.base64 && String(params.base64).trim());

    if (!hasSource) {
      issues.push({
        error: "parameter_missing",
        detail: "file_extract requires one source: file_path, file_id, or base64.",
      });
    }

    const format = params.format;
    if (format && typeof format === "string" && !format.includes("${") && !FILE_FORMATS.includes(format as any)) {
      issues.push({
        error: "invalid_parameter",
        detail: `Unknown format '${format}'. Valid: ${FILE_FORMATS.join(", ")}.`,
      });
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const validated = FileExtractInputSchema.parse(ctx.input);
    const limits = loadFileExtractLimits(process.env, await currentPlanConfig());
    const storageClient = new StorageClient(undefined, ctx.context.currentUser);
    const file = unwrapCompressedFile(await loadInputBytes(storageClient, validated, limits), limits);
    const format = resolveFormat(validated.format, file.filename, file.mimeType, file.bytes);
    assertArchiveWithinLimits(file, format, limits);

    const action = extractActions.find((candidate) => candidate.type === format);
    if (!action) {
      throw new Error(`File extract handler not found for format: ${format}`);
    }

    return action.run({
      ...ctx,
      input: validated,
      file,
      format,
    });
  },
});

export * from "./actions";
export * from "./shared";
