import { describe, it, expect, spyOn, afterEach } from "bun:test";
import PizZip from "pizzip";
import * as XLSX from "xlsx";
import {
  applyLimit,
  FileExtractLimitExceeded,
  loadFileExtractLimits,
  SHADOW_LOG_PREFIX,
  type FileExtractLimits,
} from "../file-extract/limits";
import { inspectZip, looksLikeZip } from "../file-extract/zip-inspect";
import { userLogNode } from "../../../core/userLog";
import { redisClient } from "../../../core/redis";
import { assertArchiveWithinLimits, loadInputBytes } from "../file-extract/shared";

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

/** ZIP con `entries` entradas de `entryBytes` bytes de ceros: comprime muchísimo. */
function buildZip(entryBytes: number, entries = 1): Buffer {
  const zip = new PizZip();
  const payload = Buffer.alloc(entryBytes, 0);
  for (let index = 0; index < entries; index += 1) {
    zip.file(`entry-${index}.bin`, payload);
  }
  return Buffer.from(zip.generate({ type: "base64", compression: "DEFLATE" }) as string, "base64");
}

function buildXlsx(): Buffer {
  const worksheet = XLSX.utils.json_to_sheet([{ name: "Ada", reps: 10 }]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Sheet1");
  return Buffer.from(XLSX.write(workbook, { type: "base64", bookType: "xlsx" }) as string, "base64");
}

// El canal que de verdad importa: `warn` de userLog es lo que acaba en
// `engine_logs` de la metrics-db, y sin eso el modo shadow no mide nada.
//
// Se espía el módulo REAL en vez de sustituirlo: `applyLimit` lo carga con un
// import dinámico, así que sustituir el módulo depende de cuándo se resuelva la
// carga — pasaba en local y fallaba en CI.
const warned = spyOn(userLogNode, "warned").mockImplementation(() => {});

/** El registro se emite sin esperarlo, así que se espera a que ocurra. */
async function esperaLlamada(espia: { mock: { calls: unknown[] } }, ms = 2000): Promise<void> {
  const limite = Date.now() + ms;
  while (espia.mock.calls.length === 0 && Date.now() < limite) {
    await new Promise((listo) => setTimeout(listo, 5));
  }
}

const spies: { mockRestore: () => void }[] = [];
afterEach(() => {
  while (spies.length) spies.pop()?.mockRestore();
});

describe("file_extract limits — configuración", () => {
  it("arranca en shadow: un despliegue nuevo no corta a nadie", () => {
    expect(loadFileExtractLimits({}).mode).toBe("shadow");
    expect(loadFileExtractLimits({ DYPAI_FILE_EXTRACT_LIMITS_MODE: "enforce" }).mode).toBe("enforce");
    // Cualquier valor raro cae del lado seguro para el cliente.
    expect(loadFileExtractLimits({ DYPAI_FILE_EXTRACT_LIMITS_MODE: "ENFORCE!" }).mode).toBe("shadow");
  });

  it("la talla del proyecto sube los topes, contra un techo duro", () => {
    const nano = loadFileExtractLimits({}, { capacity_weight: 1 });
    const small = loadFileExtractLimits({}, { capacity_weight: 10 });
    const high = loadFileExtractLimits({}, { capacity_weight: 40 });

    expect(small.maxInputBytes).toBeGreaterThan(nano.maxInputBytes);
    expect(high.maxInputBytes).toBe(128 * MB);
    expect(high.maxArchiveInputBytes).toBe(16 * MB);
  });

  it("la variable de entorno manda sobre el plan: es la palanca del operador", () => {
    const limits = loadFileExtractLimits(
      { DYPAI_FILE_EXTRACT_MAX_INPUT_MB: "5" },
      { capacity_weight: 40 },
    );
    expect(limits.maxInputBytes).toBe(5 * MB);
  });
});

describe("file_extract limits — shadow vs enforce", () => {
  it("por debajo del tope no hace nada", () => {
    expect(applyLimit(limitsFor(), { limit: "input_size", observed: 10, allowed: 20 })).toBe(false);
  });

  it("en enforce lanza un error que dice qué límite fue", () => {
    try {
      applyLimit(limitsFor(), { limit: "input_size", observed: 40 * MB, allowed: 32 * MB });
      throw new Error("debería haber lanzado");
    } catch (error) {
      expect(error).toBeInstanceOf(FileExtractLimitExceeded);
      expect((error as FileExtractLimitExceeded).limit).toBe("input_size");
      expect((error as FileExtractLimitExceeded).code).toBe("file_extract_limit_exceeded");
      expect((error as Error).message).toContain("40 MB");
      expect((error as Error).message).toContain("32 MB");
    }
  });

  it("manda la medición a engine_logs, no sólo a los logs del pod", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warn);
    warned.mockClear();

    applyLimit(limitsFor({ mode: "shadow" }), {
      limit: "input_size",
      observed: 40 * MB,
      allowed: 32 * MB,
      context: { filename: "informe.xlsx" },
    });

    await esperaLlamada(warned);

    expect(warned).toHaveBeenCalled();
    const [meta, message] = warned.mock.calls[0] as unknown as [Record<string, unknown>, string];
    expect(meta.node_type).toBe("file_extract");
    expect(meta.error_type).toBe("input_size");
    expect(meta.usage).toBe(40 * MB);
    expect(meta.limit).toBe(32 * MB);
    expect(message).toContain("shadow mode");
  });

  it("en shadow no corta, pero deja la medición en el log", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warn);

    const blocked = applyLimit(limitsFor({ mode: "shadow" }), {
      limit: "archive_output_size",
      observed: 700 * MB,
      allowed: 64 * MB,
      context: { format: "xlsx" },
    });

    expect(blocked).toBe(true);
    const line = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(line).toContain(SHADOW_LOG_PREFIX);
    expect(line).toContain("limit=archive_output_size");
    expect(line).toContain(`observed=${700 * MB}`);
    expect(line).toContain("format=xlsx");
  });
});

describe("zip-inspect — leer el directorio central sin descomprimir", () => {
  it("reconoce un ZIP y descarta lo que no lo es", () => {
    expect(looksLikeZip(buildXlsx())).toBe(true);
    expect(looksLikeZip(Buffer.from("nombre,reps\nAda,10\n"))).toBe(false);
    expect(inspectZip(Buffer.from("nombre,reps\nAda,10\n"))).toBeNull();
  });

  it("lee entradas y tamaños declarados de un xlsx real", () => {
    const inspection = inspectZip(buildXlsx());
    expect(inspection).not.toBeNull();
    expect(inspection!.unverifiable).toBe(false);
    expect(inspection!.entries).toBeGreaterThan(0);
    expect(inspection!.declaredUncompressedBytes).toBeGreaterThan(0);
  });

  it("ve el tamaño real de una bomba aunque el fichero sea diminuto", () => {
    const bomb = buildZip(8 * MB);
    const inspection = inspectZip(bomb)!;

    // El fichero cabe en un correo; lo que declara dentro no.
    expect(bomb.byteLength).toBeLessThan(1 * MB);
    expect(inspection.declaredUncompressedBytes).toBeGreaterThanOrEqual(8 * MB);
    expect(inspection.unverifiable).toBe(false);
  });

  it("un ZIP ilegible se marca no verificable, no se da por bueno", () => {
    const truncated = buildZip(1024).subarray(0, 64);
    const inspection = inspectZip(truncated);
    expect(inspection?.unverifiable).toBe(true);
  });
});

describe("assertArchiveWithinLimits — antes de dárselo al parser", () => {
  it("deja pasar un xlsx legítimo", () => {
    const file = { bytes: buildXlsx(), filename: "alumnos.xlsx" };
    expect(() => assertArchiveWithinLimits(file, "xlsx", limitsFor())).not.toThrow();
  });

  it("corta la bomba por el tamaño descomprimido que declara", () => {
    const file = { bytes: buildZip(8 * MB), filename: "bomba.xlsx" };
    const limits = limitsFor({ maxDecompressedBytes: 1 * MB });

    expect(() => assertArchiveWithinLimits(file, "xlsx", limits)).toThrow(FileExtractLimitExceeded);
    try {
      assertArchiveWithinLimits(file, "xlsx", limits);
    } catch (error) {
      expect((error as FileExtractLimitExceeded).limit).toBe("archive_output_size");
    }
  });

  it("corta por número de entradas", () => {
    const file = { bytes: buildZip(16, 600), filename: "muchas.xlsx" };
    const limits = limitsFor({ maxArchiveEntries: 100 });
    try {
      assertArchiveWithinLimits(file, "xlsx", limits);
      throw new Error("debería haber lanzado");
    } catch (error) {
      expect((error as FileExtractLimitExceeded).limit).toBe("archive_entries");
    }
  });

  it("corta por el peso del contenedor antes de mirar dentro", () => {
    const file = { bytes: buildZip(8 * MB), filename: "gordo.xlsx" };
    const limits = limitsFor({ maxArchiveInputBytes: 1024 });
    try {
      assertArchiveWithinLimits(file, "xlsx", limits);
      throw new Error("debería haber lanzado");
    } catch (error) {
      expect((error as FileExtractLimitExceeded).limit).toBe("archive_input_size");
    }
  });

  it("en shadow registra la bomba pero la deja pasar", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warn);
    const file = { bytes: buildZip(8 * MB), filename: "bomba.xlsx" };

    expect(() =>
      assertArchiveWithinLimits(file, "xlsx", limitsFor({ mode: "shadow", maxDecompressedBytes: 1 * MB })),
    ).not.toThrow();
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("limit=archive_output_size");
  });

  it("no se mete con formatos que no son contenedores", () => {
    const file = { bytes: Buffer.from("nombre,reps\nAda,10\n"), filename: "datos.csv" };
    expect(() => assertArchiveWithinLimits(file, "csv", limitsFor({ maxDecompressedBytes: 1 }))).not.toThrow();
  });
});

describe("loadInputBytes — tope de entrada", () => {
  const fakeStorage = (declaredSize: number) => ({
    async getObjectInfo() {
      return { name: "informe.csv", mime_type: "text/csv", size: declaredSize, metadata: {} };
    },
    async signDownload() {
      return { signed_url: "https://signed.example/informe.csv" };
    },
  });

  it("rechaza base64 por encima del tope", async () => {
    const base64 = Buffer.alloc(2048, 0).toString("base64");
    await expect(
      loadInputBytes({} as any, { bucket: "b", base64 }, limitsFor({ maxInputBytes: 1024 })),
    ).rejects.toThrow(FileExtractLimitExceeded);
  });

  it("rechaza por la metadata de storage sin llegar a descargar", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    spies.push(fetchSpy);

    await expect(
      loadInputBytes(
        fakeStorage(50 * MB) as any,
        { bucket: "b", file_path: "informe.csv" },
        limitsFor({ maxInputBytes: 1 * MB }),
      ),
    ).rejects.toThrow(FileExtractLimitExceeded);

    // Lo caro es descargarse el fichero: el tope tiene que actuar antes.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("vuelve a comprobar con los bytes en la mano: la metadata la escribe quien sube", async () => {
    const payload = Buffer.alloc(4 * MB, 0x41);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(payload, { status: 200, headers: { "content-type": "text/csv" } }),
    );
    spies.push(fetchSpy);

    // Declara 1 KB, entrega 4 MB.
    await expect(
      loadInputBytes(
        fakeStorage(1024) as any,
        { bucket: "b", file_path: "informe.csv" },
        limitsFor({ maxInputBytes: 2 * MB }),
      ),
    ).rejects.toThrow(FileExtractLimitExceeded);
    expect(fetchSpy).toHaveBeenCalled();
  });
});

describe("file_extract limits — la medición que quita la ambigüedad del shadow", () => {
  /** Redis de mentira: sólo lo que usa el histograma. */
  function fakeRedis() {
    const hash = new Map<string, number>();
    const expires: number[] = [];
    return {
      hash,
      expires,
      client: {
        async hincrby(_key: string, field: string, by: number) {
          const next = (hash.get(field) ?? 0) + by;
          hash.set(field, next);
          return next;
        },
        async expire(_key: string, seconds: number) {
          expires.push(seconds);
          return 1;
        },
      },
    };
  }

  async function esperaEscritura(r: ReturnType<typeof fakeRedis>, ms = 2000): Promise<void> {
    const limite = Date.now() + ms;
    while (r.hash.size === 0 && Date.now() < limite) {
      await new Promise((listo) => setTimeout(listo, 5));
    }
  }

  it("cuenta un fichero que NO llega al tope — el caso que hoy no deja rastro", async () => {
    const r = fakeRedis();
    const espia = spyOn(redisClient, "getClient").mockReturnValue(r.client as never);
    spies.push(espia);

    // 2 MB con un tope de 32: no dispara nada, y hoy sería silencio absoluto.
    applyLimit(limitsFor({ mode: "shadow" }), {
      limit: "input_size",
      observed: 2 * MB,
      allowed: 32 * MB,
    });

    await esperaEscritura(r);
    expect(r.hash.get("lt_4mb")).toBe(1);
    expect(r.expires).toEqual([30 * 24 * 60 * 60]);
  });

  it("distingue lo que se pasa del tope de lo que cabe", async () => {
    const r = fakeRedis();
    const espia = spyOn(redisClient, "getClient").mockReturnValue(r.client as never);
    spies.push(espia);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warn);

    applyLimit(limitsFor({ mode: "shadow" }), {
      limit: "archive_input_size",
      observed: 40 * MB,
      allowed: 4 * MB,
    });

    await esperaEscritura(r);
    expect(r.hash.get("over_limit")).toBe(1);
  });

  it("no mide en enforce: la decisión ya está tomada", async () => {
    const r = fakeRedis();
    const espia = spyOn(redisClient, "getClient").mockReturnValue(r.client as never);
    spies.push(espia);

    applyLimit(limitsFor({ mode: "enforce" }), {
      limit: "input_size",
      observed: 2 * MB,
      allowed: 32 * MB,
    });

    await new Promise((listo) => setTimeout(listo, 40));
    expect(r.hash.size).toBe(0);
  });

  it("reparte por tramos", async () => {
    const casos: [number, string][] = [
      [512 * 1024, "lt_1mb"],
      [3 * MB, "lt_4mb"],
      [10 * MB, "lt_16mb"],
      [200 * MB, "gte_128mb"],
    ];
    for (const [bytes, tramo] of casos) {
      const r = fakeRedis();
      const espia = spyOn(redisClient, "getClient").mockReturnValue(r.client as never);
      applyLimit(limitsFor({ mode: "shadow" }), {
        limit: "input_size",
        observed: bytes,
        allowed: 256 * MB,
      });
      await esperaEscritura(r);
      expect(r.hash.get(tramo)).toBe(1);
      espia.mockRestore();
    }
  });

  it("si Redis no está, la extracción sigue su curso", async () => {
    const espia = spyOn(redisClient, "getClient").mockReturnValue(null as never);
    spies.push(espia);
    expect(() =>
      applyLimit(limitsFor({ mode: "shadow" }), { limit: "input_size", observed: 1, allowed: 2 }),
    ).not.toThrow();
  });
});
