import { describe, it, expect, afterAll, mock } from "bun:test";
import PizZip from "pizzip";
import { mockContext } from "./helpers";
import * as realStorage from "../../../core/storage";

function buildDocxTemplate(bodyXml: string): string {
  const zip = new PizZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  return zip.generate({ type: "base64" }) as string;
}

function buildMinimalDocxTemplate(): string {
  return buildDocxTemplate("<w:p><w:r><w:t>{name}</w:t></w:r></w:p>");
}

interface CapturedUpload {
  filename: string;
  bytes: Buffer;
}

const uploads: CapturedUpload[] = [];

function lastUpload(): CapturedUpload {
  const upload = uploads.at(-1);
  if (!upload) throw new Error("No upload was captured.");
  return upload;
}

mock.module("../../../core/storage", () => ({
  StorageClient: class {
    async signDownload() {
      return { signed_url: "https://signed.example/template.docx" };
    }
    async uploadFile(_bucket: string, filename: string, content: Buffer | Uint8Array | string) {
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content as any);
      uploads.push({ filename, bytes });
      return {
        id: "file-docx-1",
        name: `documents/${filename}`,
        size: bytes.byteLength,
        mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
    }
  },
}));

const { DocxRenderTemplateNode } = await import("../docx-render-template");

afterAll(() => {
  mock.module("../../../core/storage", () => ({ ...realStorage }));
});

describe("docx_render_template", () => {
  it("renders placeholders from inline base64 template and uploads output", async () => {
    uploads.length = 0;
    const templateBase64 = buildMinimalDocxTemplate();

    const result = await DocxRenderTemplateNode.run(
      mockContext({
        template_base64: templateBase64,
        data: { name: "Pepe Incyde" },
        output_filename: "plan.docx",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.filename).toBe("plan.docx");
    expect(lastUpload().filename).toBe("plan.docx");
    expect(lastUpload().bytes.byteLength).toBeGreaterThan(100);

    const renderedZip = new PizZip(lastUpload().bytes);
    const documentXml = renderedZip.file("word/document.xml")?.asText() || "";
    expect(documentXml.includes("Pepe Incyde")).toBe(true);
    expect(documentXml.includes("{name}")).toBe(false);
  });

  it("does not throw on a missing tag and renders the missing_value placeholder", async () => {
    uploads.length = 0;
    const templateBase64 = buildDocxTemplate(
      "<w:p><w:r><w:t>{name}</w:t></w:r></w:p><w:p><w:r><w:t>{cif}</w:t></w:r></w:p>",
    );

    const result = await DocxRenderTemplateNode.run(
      mockContext({
        template_base64: templateBase64,
        data: { name: "Pepe Incyde" },
        output_filename: "plan.docx",
      }),
    );

    expect(result.status).toBe("completed");
    const documentXml = new PizZip(lastUpload().bytes).file("word/document.xml")?.asText() || "";
    expect(documentXml.includes("Pepe Incyde")).toBe(true);
    expect(documentXml.includes("PENDIENTE")).toBe(true);
    expect(documentXml.includes("{cif}")).toBe(false);
  });

  it("honors a custom missing_value", async () => {
    uploads.length = 0;
    const templateBase64 = buildDocxTemplate("<w:p><w:r><w:t>{cif}</w:t></w:r></w:p>");

    await DocxRenderTemplateNode.run(
      mockContext({
        template_base64: templateBase64,
        data: {},
        output_filename: "plan.docx",
        missing_value: "TBD",
      }),
    );

    const documentXml = new PizZip(lastUpload().bytes).file("word/document.xml")?.asText() || "";
    expect(documentXml.includes("TBD")).toBe(true);
  });

  it("renders table-row repeaters via paragraphLoop", async () => {
    uploads.length = 0;
    const templateBase64 = buildDocxTemplate(
      "<w:p><w:r><w:t>{#items}</w:t></w:r></w:p><w:p><w:r><w:t>{label}</w:t></w:r></w:p><w:p><w:r><w:t>{/items}</w:t></w:r></w:p>",
    );

    await DocxRenderTemplateNode.run(
      mockContext({
        template_base64: templateBase64,
        data: { items: [{ label: "Alpha" }, { label: "Beta" }] },
        output_filename: "plan.docx",
      }),
    );

    const documentXml = new PizZip(lastUpload().bytes).file("word/document.xml")?.asText() || "";
    expect(documentXml.includes("Alpha")).toBe(true);
    expect(documentXml.includes("Beta")).toBe(true);
  });
});
