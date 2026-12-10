import { describe, it, expect } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  gunzipBounded,
  looksLikeGzip,
  stripGzipExtension,
  unwrapGzip,
} from "../file-extract/decompress";
import { unwrapCompressedFile } from "../file-extract/shared";
import { FileExtractLimitExceeded, type FileExtractLimits } from "../file-extract/limits";

const MB = 1024 * 1024;

function limitsFor(overrides: Partial<FileExtractLimits> = {}): FileExtractLimits {
  return {
    mode: "enforce",
    maxInputBytes: 32 * MB,
    maxArchiveInputBytes: 8 * MB,
    maxDecompressedBytes: 64 * MB,
    maxArchiveEntries: 512,
    downloadTimeoutMs: 30_000,
    ...overrides,
  };
}

/** Lo que manda Amazon: un informe en TSV comprimido como contenido. */
const AMAZON_REPORT_TSV = [
  "order-id\tpurchase-date\tquantity",
  "111-2223334-4445556\t2026-08-31T09:12:00Z\t2",
  "222-3334445-5556667\t2026-08-31T10:03:00Z\t1",
].join("\n");

describe("gzip — abrir el sobre", () => {
  it("reconoce la firma 1f 8b", () => {
    expect(looksLikeGzip(gzipSync(Buffer.from(AMAZON_REPORT_TSV)))).toBe(true);
    expect(looksLikeGzip(Buffer.from(AMAZON_REPORT_TSV))).toBe(false);
  });

  it("descomprime el informe y deja el TSV intacto", () => {
    const { bytes, compression } = unwrapGzip(gzipSync(Buffer.from(AMAZON_REPORT_TSV)), limitsFor());
    expect(compression).toBe("gzip");
    expect(bytes.toString("utf8")).toBe(AMAZON_REPORT_TSV);
  });

  it("deja pasar sin tocar lo que no viene comprimido", () => {
    const plain = Buffer.from(AMAZON_REPORT_TSV);
    const result = unwrapGzip(plain, limitsFor());
    expect(result.compression).toBeUndefined();
    expect(result.bytes).toBe(plain);
  });

  it("corta la bomba en el techo en vez de comerse la memoria", () => {
    // 200 MB de ceros -> ~200 KB comprimidos. Ratio ~1029:1, el máximo de gzip.
    const bomb = gzipSync(Buffer.alloc(200 * MB, 0));
    expect(bomb.byteLength).toBeLessThan(1 * MB);

    try {
      gunzipBounded(bomb, limitsFor({ maxDecompressedBytes: 1 * MB }));
      throw new Error("debería haber lanzado");
    } catch (error) {
      expect(error).toBeInstanceOf(FileExtractLimitExceeded);
      expect((error as FileExtractLimitExceeded).limit).toBe("decompressed_size");
    }
  });

  it("rechaza el anidamiento: es el camino de la bomba, no un caso de uso", () => {
    const nested = gzipSync(gzipSync(Buffer.from(AMAZON_REPORT_TSV)));
    expect(() => unwrapGzip(nested, limitsFor())).toThrow(/nested gzip/i);
  });

  it("aplica el tope de entrada también al sobre", () => {
    const gz = gzipSync(Buffer.from(AMAZON_REPORT_TSV));
    expect(() => unwrapGzip(gz, limitsFor({ maxInputBytes: 4 }))).toThrow(FileExtractLimitExceeded);
  });

  it("no tiene modo shadow: un camino nuevo nace aplicando el límite", () => {
    const bomb = gzipSync(Buffer.alloc(64 * MB, 0));
    expect(() =>
      gunzipBounded(bomb, limitsFor({ mode: "shadow", maxDecompressedBytes: 1 * MB })),
    ).toThrow(FileExtractLimitExceeded);
  });

  it("un gzip corrupto falla con un mensaje que se entiende", () => {
    const broken = Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from("no soy un gzip")]);
    expect(() => gunzipBounded(broken, limitsFor())).toThrow(/could not decompress the gzip file/i);
  });
});

describe("gzip — la envoltura no confunde a la detección de formato", () => {
  it("quita el .gz del nombre para que se vea el formato de dentro", () => {
    expect(stripGzipExtension("ventas.tsv.gz")).toBe("ventas.tsv");
    expect(stripGzipExtension("informe.csv.GZ")).toBe("informe.csv");
    expect(stripGzipExtension("informe.csv")).toBe("informe.csv");
    expect(stripGzipExtension(undefined)).toBeUndefined();
  });

  it("descarta el mime del sobre y conserva el del contenido", () => {
    const gz = gzipSync(Buffer.from(AMAZON_REPORT_TSV));

    const envelope = unwrapCompressedFile(
      { bytes: gz, filename: "ventas.tsv.gz", mimeType: "application/gzip" },
      limitsFor(),
    );
    expect(envelope.filename).toBe("ventas.tsv");
    expect(envelope.mimeType).toBeUndefined();
    expect(envelope.compression).toBe("gzip");

    const typed = unwrapCompressedFile(
      { bytes: gz, filename: "ventas.tsv.gz", mimeType: "text/tab-separated-values" },
      limitsFor(),
    );
    expect(typed.mimeType).toBe("text/tab-separated-values");
  });

  it("un fichero sin comprimir sale igual que entró", () => {
    const file = { bytes: Buffer.from(AMAZON_REPORT_TSV), filename: "ventas.tsv", mimeType: "text/csv" };
    expect(unwrapCompressedFile(file, limitsFor())).toBe(file);
  });
});
