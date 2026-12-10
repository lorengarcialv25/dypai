import { describe, it, expect, afterAll, mock } from "bun:test";
import { gzipSync } from "node:zlib";
import PizZip from "pizzip";
import * as XLSX from "xlsx";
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

function buildXlsxBase64(rows: Record<string, unknown>[]): string {
  const worksheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Students");
  return XLSX.write(workbook, { type: "base64", bookType: "xlsx" }) as string;
}

const storageFiles = new Map<string, Buffer>();

function registerStorageFile(path: string, bytes: Buffer, mimeType?: string) {
  storageFiles.set(path, bytes);
}

mock.module("../../../core/storage", () => ({
  StorageClient: class {
    async getObjectInfo(_bucket: string, idOrPath: string) {
      const bytes = storageFiles.get(idOrPath);
      if (!bytes) {
        throw new Error(`Missing storage fixture for '${idOrPath}'.`);
      }
      return {
        name: idOrPath,
        mime_type: mimeTypeForPath(idOrPath),
        metadata: { original_filename: idOrPath.split("/").pop() },
        size: bytes.byteLength,
      };
    }
    async signDownload(_bucket: string, filePath: string) {
      return { signed_url: `https://signed.example/${encodeURIComponent(filePath)}` };
    }
  },
}));

function mimeTypeForPath(filePath: string): string {
  if (filePath.endsWith(".csv")) return "text/csv";
  if (filePath.endsWith(".html")) return "text/html";
  if (filePath.endsWith(".pdf")) return "application/pdf";
  if (filePath.endsWith(".docx")) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (filePath.endsWith(".xlsx")) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  return "application/octet-stream";
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  const match = /https:\/\/signed\.example\/(.+)$/.exec(url);
  if (match) {
    const filePath = decodeURIComponent(match[1]);
    const bytes = storageFiles.get(filePath);
    if (!bytes) {
      return new Response("not found", { status: 404 });
    }
    return new Response(bytes, {
      status: 200,
      headers: { "content-type": mimeTypeForPath(filePath) },
    });
  }
  return originalFetch(input);
}) as typeof fetch;

mock.module("unpdf", () => ({
  extractText: async () => ({
    totalPages: 1,
    text: "Sample PDF text",
  }),
}));

const { FileExtractNode } = await import("../file-extract");

afterAll(() => {
  mock.module("../../../core/storage", () => ({ ...realStorage }));
  globalThis.fetch = originalFetch;
});

describe("file_extract", () => {
  it("extracts CSV rows from inline base64", async () => {
    const base64 = Buffer.from("name,score\nPepe,10\nAna,20", "utf8").toString("base64");

    const result = await FileExtractNode.run(
      mockContext({
        base64,
        format: "csv",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.format).toBe("csv");
    expect(result.rows).toEqual([
      { name: "Pepe", score: "10" },
      { name: "Ana", score: "20" },
    ]);
    expect(result.row_count).toBe(2);
  });

  it("extracts XLSX rows from inline base64", async () => {
    const base64 = buildXlsxBase64([
      { name: "Pepe", score: 10 },
      { name: "Ana", score: 20 },
    ]);

    const result = await FileExtractNode.run(
      mockContext({
        base64,
        format: "xlsx",
        sheet: "Students",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.format).toBe("xlsx");
    expect(result.sheet).toBe("Students");
    expect(result.rows).toEqual([
      { name: "Pepe", score: "10" },
      { name: "Ana", score: "20" },
    ]);
  });

  it("extracts HTML text and tables", async () => {
    const html = "<html><body><p>Hello HTML</p><table><tr><td>A</td><td>B</td></tr></table></body></html>";
    const base64 = Buffer.from(html, "utf8").toString("base64");

    const result = await FileExtractNode.run(
      mockContext({
        base64,
        format: "html",
        output: "both",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.format).toBe("html");
    expect(String(result.text)).toContain("Hello HTML");
    expect(result.tables).toEqual([[["A", "B"]]]);
    expect(result.table_count).toBe(1);
  });

  it("extracts DOCX text from inline base64", async () => {
    const base64 = buildDocxTemplate("<w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p>");

    const result = await FileExtractNode.run(
      mockContext({
        base64,
        format: "docx",
        output: "text",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.format).toBe("docx");
    expect(String(result.text)).toContain("Hello DOCX");
  });

  it("extracts PDF text", async () => {
    const base64 = Buffer.from("%PDF-1.0 sample", "utf8").toString("base64");

    const result = await FileExtractNode.run(
      mockContext({
        base64,
        format: "pdf",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.format).toBe("pdf");
    expect(result.text).toBe("Sample PDF text");
    expect(result.metadata).toEqual({ pages: 1 });
  });

  it("auto-detects format from storage file extension", async () => {
    storageFiles.clear();
    registerStorageFile(
      "uploads/students.csv",
      Buffer.from("name,score\nPepe,10", "utf8"),
    );

    const result = await FileExtractNode.run(
      mockContext({
        file_path: "uploads/students.csv",
        format: "auto",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.format).toBe("csv");
    expect(result.filename).toBe("students.csv");
    expect(result.rows).toEqual([{ name: "Pepe", score: "10" }]);
  });
  it("decompresses a gzipped Amazon report from storage and reads it as TSV", async () => {
    storageFiles.clear();
    const report = [
      "order-id\tpurchase-date\tquantity",
      "111-2223334-4445556\t2026-08-31T09:12:00Z\t2",
    ].join("\n");
    registerStorageFile("uploads/ventas.tsv.gz", gzipSync(Buffer.from(report, "utf8")));

    const result = await FileExtractNode.run(
      mockContext({
        file_path: "uploads/ventas.tsv.gz",
        format: "auto",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.format).toBe("csv");
    expect(result.compression).toBe("gzip");
    // El .gz sale del nombre para que la detección vea el fichero de dentro.
    expect(result.filename).toBe("ventas.tsv");
    expect(result.rows).toEqual([
      { "order-id": "111-2223334-4445556", "purchase-date": "2026-08-31T09:12:00Z", quantity: "2" },
    ]);
  });

  it("decompresses gzipped inline base64 too", async () => {
    const base64 = gzipSync(Buffer.from("name,score\nPepe,10", "utf8")).toString("base64");

    const result = await FileExtractNode.run(
      mockContext({
        base64,
        format: "csv",
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.compression).toBe("gzip");
    expect(result.rows).toEqual([{ name: "Pepe", score: "10" }]);
  });
});
