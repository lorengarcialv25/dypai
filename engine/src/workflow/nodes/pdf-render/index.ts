import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { defaultPdfRenderDeps, runPdfRender } from "./runner";

/**
 * `pdf_render` — managed HTML → PDF (capability `dypai.pdf.renderHtml`).
 *
 * The template is filled OUTSIDE the engine by the `pdf-renderer` service
 * (closed Handlebars subset + Gotenberg). The engine validates, admits, fetches
 * assets from the project's storage, calls the renderer, and stores the PDF in a
 * private bucket of the same project. See `runner.ts` for the pipeline and
 * `contrato-v1.md` (HM-965) for the contract.
 *
 * `template`, `header_template` and `footer_template` are `renderMode: "raw"`:
 * the workflow's `${...}` resolver must not touch them (Handlebars `{{#each}}`
 * would otherwise start a Nunjucks comment, and `${input.x}` would inject
 * unescaped caller input into HTML). Data goes through `data`, which resolves
 * refs normally and is escaped by the renderer.
 */
export const PdfRenderNode = defineNode({
  type: "pdf_render",
  displayName: "Render PDF",
  description:
    "Generate a PDF from an HTML + Handlebars template and JSON data, and store it in a private bucket of the project.",
  icon: "lucide:file-type",
  color: "#dc2626",
  version: "1.0.0",
  category: "Documents",
  // Renders cost shared capacity and write storage: keep them out of agent tools in v1.
  callableByAgent: false,

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "render_html",
      options: [
        {
          name: "Render HTML to PDF",
          value: "render_html",
          description: "Fill an HTML + Handlebars template with data and store the PDF.",
        },
      ],
      visibility: "both",
    },
    {
      name: "template",
      displayName: "HTML Template",
      type: "string",
      required: true,
      renderMode: "raw",
      description:
        "HTML with a closed Handlebars subset ({{a.b}}, #if, #unless, #each over arrays, #with; helpers money, number, date, upper, eq). Values come from 'data'. Max 256 KB. Workflow ${...} placeholders are NOT resolved here.",
      typeOptions: { widget: "code_editor", language: "html", rows: 16 },
      visibility: "both",
    },
    {
      name: "header_template",
      displayName: "Header Template",
      type: "string",
      renderMode: "raw",
      description: "Optional HTML header, rendered with the same data. Max 64 KB.",
      typeOptions: { widget: "code_editor", language: "html", rows: 4 },
      visibility: "both",
    },
    {
      name: "footer_template",
      displayName: "Footer Template",
      type: "string",
      renderMode: "raw",
      description:
        "Optional HTML footer. Use <span class=\"pageNumber\"></span> / <span class=\"totalPages\"></span>. Max 64 KB.",
      typeOptions: { widget: "code_editor", language: "html", rows: 4 },
      visibility: "both",
    },
    {
      name: "data",
      displayName: "Data",
      type: "json",
      default: {},
      description: "Object available to the template. Supports ${...} refs. Max 1 MB as JSON, depth 16, arrays up to 5000 items.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "required",
      displayName: "Required Fields",
      type: "multiOptions",
      default: [],
      description: "Dotted paths in 'data' that must not be null, missing or \"\" (e.g. invoice.number). Checked before rendering.",
      visibility: "both",
    },
    {
      name: "assets",
      displayName: "Assets",
      type: "json",
      default: {},
      description:
        "Images from this project's storage: { \"logo.png\": { \"bucket\": \"brand\", \"path\": \"logo.png\" } }. Up to 10, 5 MB total; PNG, JPEG, SVG or WebP. Reference them by name in the template (src=\"logo.png\").",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "document_key",
      displayName: "Document Key",
      type: "string",
      description:
        "Optional stable identity (e.g. the invoice number). Same key and same content returns the stored PDF; same key with different content fails. Without it, each workflow execution creates its own document.",
      visibility: "both",
    },
    {
      name: "locale",
      displayName: "Locale",
      type: "string",
      default: "es-ES",
      description: "BCP-47 locale for money/number/date helpers.",
      visibility: "both",
    },
    {
      name: "currency",
      displayName: "Currency",
      type: "string",
      default: "EUR",
      description: "ISO 4217 currency for the money helper.",
      visibility: "both",
    },
    {
      name: "timezone",
      displayName: "Time Zone",
      type: "string",
      default: "Europe/Madrid",
      description: "IANA time zone for the date helper.",
      visibility: "both",
    },
    {
      name: "paper",
      displayName: "Paper",
      type: "options",
      default: "A4",
      options: [
        { name: "A4", value: "A4" },
        { name: "Letter", value: "Letter" },
      ],
      visibility: "both",
    },
    {
      name: "landscape",
      displayName: "Landscape",
      type: "boolean",
      default: false,
      visibility: "both",
    },
    {
      name: "margin_mm",
      displayName: "Margins (mm)",
      type: "json",
      default: { top: 15, right: 15, bottom: 15, left: 15 },
      description: "{ top, right, bottom, left } in millimetres, 0–50 each.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "filename",
      displayName: "File Name",
      type: "string",
      default: "documento.pdf",
      description: "Sanitized to letters, digits, '.', '_' and '-' (max 100) ending in .pdf.",
      visibility: "both",
    },
    {
      name: "output_bucket",
      displayName: "Output Bucket",
      type: "string",
      required: true,
      description: "Existing PRIVATE bucket of this project where the PDF is stored.",
      visibility: "both",
    },
    {
      name: "signed_url",
      displayName: "Return Signed URL",
      type: "boolean",
      default: false,
      description: "Also return a download URL valid for 15 minutes.",
      visibility: "both",
    },
  ],

  output_schema: {
    type: "object",
    properties: {
      ok: { type: "boolean", description: "Always true on success." },
      bucket: { type: "string", description: "Private bucket holding the PDF." },
      path: { type: "string", description: "Storage path: pdf/<key>/<attempt>/<filename>. Pass { bucket, path } to email attachments." },
      filename: { type: "string" },
      size_bytes: { type: "integer" },
      pages: { type: "integer" },
      sha256: { type: "string", description: "Hex SHA-256 of the PDF bytes." },
      reused: { type: "boolean", description: "True when an identical PDF for this document key already existed." },
      signed_url: { type: "string", description: "Only when signed_url=true. Valid for 15 minutes." },
    },
    required: ["ok", "bucket", "path", "filename", "size_bytes", "pages", "sha256", "reused"],
  },

  getSafeLogContext: ({ input, result }) => ({
    output_bucket: input?.output_bucket,
    asset_count: input?.assets && typeof input.assets === "object" ? Object.keys(input.assets).length : 0,
    has_document_key: Boolean(input?.document_key),
    ...(result ? { pages: result.pages, size_bytes: result.size_bytes, reused: result.reused } : {}),
  }),

  run: async (ctx: NodeExecutionContext) => runPdfRender(ctx, defaultPdfRenderDeps()),
});
