import Docxtemplater from "docxtemplater";
import PizZip from "pizzip";
import * as path from "path";
import { z } from "zod";
import { StorageClient } from "../../../core/storage";
import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const BooleanLikeSchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  return value;
}, z.boolean());

const InputSchema = z.object({
  template_bucket: z.string().default("dypai-storage"),
  template_path: z.string().optional(),
  template_base64: z.string().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
  output_bucket: z.string().default("dypai-storage"),
  output_path: z.string().optional(),
  output_filename: z.string().optional(),
  prefix: z.string().optional(),
  // Rendering options — defaults match the browser-side docxtemplater config
  // (src/lib/report-export.ts) so server output is byte-identical to client.
  missing_value: z.string().default("PENDIENTE"),
  linebreaks: BooleanLikeSchema.default(true),
  paragraph_loop: BooleanLikeSchema.default(true),
});

function decodeBase64Content(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUrlMatch = /^data:[^;]+;base64,(.+)$/i.exec(trimmed);
  const payload = dataUrlMatch ? dataUrlMatch[1] : trimmed;
  return Buffer.from(payload, "base64");
}

async function loadTemplateBytes(
  storageClient: StorageClient,
  bucket: string,
  templatePath?: string,
  templateBase64?: string,
): Promise<Buffer> {
  if (templateBase64?.trim()) {
    return decodeBase64Content(templateBase64);
  }
  if (!templatePath?.trim()) {
    throw new Error("Provide template_path or template_base64.");
  }

  const signResult = await storageClient.signDownload(bucket, templatePath.trim(), 5, false) as {
    signed_url?: string;
  };
  if (!signResult?.signed_url) {
    throw new Error(`Could not sign download for template '${templatePath}'.`);
  }

  const response = await fetch(signResult.signed_url);
  if (!response.ok) {
    throw new Error(`Failed to read template from storage (${response.status}).`);
  }

  return Buffer.from(await response.arrayBuffer());
}

interface RenderOptions {
  missingValue: string;
  linebreaks: boolean;
  paragraphLoop: boolean;
}

function renderDocx(
  templateBytes: Buffer,
  data: Record<string, unknown>,
  options: RenderOptions,
): Buffer {
  const zip = new PizZip(templateBytes);
  const doc = new Docxtemplater(zip, {
    paragraphLoop: options.paragraphLoop,
    linebreaks: options.linebreaks,
    // Tolerant missing-tag handling: never throw on an absent field. Missing
    // scalars (and unresolved loop/section values) render as missingValue so a
    // template with any empty field still produces a document — mirrors the
    // client's nullGetter (default "PENDIENTE").
    nullGetter(part: { module?: string }): string {
      if (part && part.module === "rawxml") return "";
      return options.missingValue;
    },
  });
  doc.render(data);
  return doc.getZip().generate({
    type: "nodebuffer",
    compression: "DEFLATE",
  }) as Buffer;
}

function resolveOutputPath(
  outputPath?: string,
  outputFilename?: string,
  templatePath?: string,
): { filePath: string; filename: string; prefix?: string } {
  const filename = (outputFilename || "").trim()
    || (templatePath ? `filled-${path.basename(templatePath)}` : "filled-document.docx");

  const explicitPath = (outputPath || "").trim();
  if (explicitPath) {
    const prefix = explicitPath.includes("/") ? path.dirname(explicitPath) : undefined;
    return {
      filePath: explicitPath,
      filename: path.basename(explicitPath) || filename,
      prefix: prefix && prefix !== "." ? prefix : undefined,
    };
  }

  return { filePath: filename, filename };
}

export const DocxRenderTemplateNode = defineNode({
  type: "docx_render_template",
  displayName: "Render DOCX Template",
  description:
    "Fill a Word (.docx) template with JSON data using docxtemplater tags ({field}, {#repeaters}...{/repeaters}).",
  icon: "lucide:file-text",
  color: "#2563eb",
  version: "0.0.1",
  category: "Documents",

  parameters: [
    {
      name: "template_bucket",
      displayName: "Template Bucket",
      type: "string",
      default: "dypai-storage",
      visibility: "both",
    },
    {
      name: "template_path",
      displayName: "Template Path",
      type: "string",
      description: "Storage path to the .docx template. Omit when using template_base64.",
      visibility: "both",
    },
    {
      name: "template_base64",
      displayName: "Template Base64",
      type: "string",
      description: "Optional inline template bytes (raw base64 or data URL).",
      visibility: "both",
    },
    {
      name: "data",
      displayName: "Data",
      type: "json",
      description: "JSON object passed to docxtemplater (supports {field} and {#table} repeaters).",
      typeOptions: { widget: "json_editor" },
      default: {},
      visibility: "both",
    },
    {
      name: "output_bucket",
      displayName: "Output Bucket",
      type: "string",
      default: "dypai-storage",
      visibility: "both",
    },
    {
      name: "output_path",
      displayName: "Output Path",
      type: "string",
      description: "Destination storage path for the filled document.",
      visibility: "both",
    },
    {
      name: "output_filename",
      displayName: "Output Filename",
      type: "string",
      description: "Used when output_path is omitted.",
      visibility: "both",
    },
    {
      name: "prefix",
      displayName: "Output Prefix",
      type: "string",
      description: "Optional folder prefix when uploading by filename only.",
      visibility: "both",
    },
    {
      name: "missing_value",
      displayName: "Missing Value Placeholder",
      type: "string",
      description:
        "Text used for any template tag with no matching data (tolerant nullGetter). Never throws on missing fields. Default 'PENDIENTE'.",
      default: "PENDIENTE",
      visibility: "both",
    },
    {
      name: "linebreaks",
      displayName: "Preserve Line Breaks",
      type: "boolean",
      description: "Render \\n in values as real line breaks. Default true.",
      default: true,
      visibility: "both",
    },
    {
      name: "paragraph_loop",
      displayName: "Paragraph Loop",
      type: "boolean",
      description: "Enable docxtemplater paragraphLoop for table-row / paragraph repeaters. Default true.",
      default: true,
      visibility: "both",
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const validated = InputSchema.parse(ctx.input);
    const storageClient = new StorageClient(undefined, ctx.context.currentUser);

    const templateBytes = await loadTemplateBytes(
      storageClient,
      validated.template_bucket,
      validated.template_path,
      validated.template_base64,
    );

    const rendered = renderDocx(templateBytes, validated.data, {
      missingValue: validated.missing_value,
      linebreaks: validated.linebreaks,
      paragraphLoop: validated.paragraph_loop,
    });
    const { filePath, filename, prefix } = resolveOutputPath(
      validated.output_path,
      validated.output_filename,
      validated.template_path,
    );

    const upload = await storageClient.uploadFile(
      validated.output_bucket,
      filename,
      rendered,
      DOCX_MIME,
      validated.prefix || prefix,
    );

    const signResult = await storageClient.signDownload(
      validated.output_bucket,
      upload.name || filePath,
      5,
      false,
    ) as { signed_url?: string };

    return {
      status: "completed",
      file_id: upload.id,
      filename,
      file_path: filePath,
      storage_path: upload.name || filePath,
      mime_type: DOCX_MIME,
      size: upload.size || rendered.byteLength,
      signed_url: signResult?.signed_url,
    };
  },
});
