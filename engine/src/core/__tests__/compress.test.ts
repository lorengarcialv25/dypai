import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { gzipSync } from "node:zlib";
import { gunzipBounded, isGzip, SANDBOX_GUNZIP_MAX_BYTES } from "../compress";
import { buildDenoUserWorkerSource } from "../compute-runtime/artifact";
import { createSandboxHelpers } from "../../workflow/nodes/javascript-code/helpers";
import { executeCodeBlock } from "../sandbox";

const MB = 1024 * 1024;

/**
 * La muestra que adjuntó el cliente en su petición (datos sintéticos, formato
 * de un informe de Brand Analytics). Su prueba de aceptación, literal: tomar
 * estos bytes, descomprimirlos y devolver el JSON parseado.
 */
const AMAZON_REPORT_GZ_BASE64 =
  "H4sIAAAAAAAC/72QXUvDMBiF/8rItZO0Y1a9S7dia9cPkorIGCUmkYXZNrTxYpT9d5O2gmzz1quQc877PifpQStU02qiBJMfklEtmxo8zvpJL45KmCt4CorSxyhdlyhFm7ciWpEyQTi2MiL2wEGe4QLczKbJTNlV3a9duWhlw+22JEuLEJxMllNNiaYGJKsB5EL3bg69OXTAZAc1PzcXg1nR9iC0+qRMRNyCtgA5OI5f8ihckYeQgN0Pwj+iTtp3bXvQWdya6is4UfNzY0TRcRr4MHgOknyTjXn11bI97QR/lXqPLjLuRQbT+mAyjtFZU73LevjvnGkjwltn6Tmm8X9WXPxV0b1eEd4vvdPu9A280H5vNwIAAA==";

/**
 * Ejecuta el `ctx.compress` REAL del harness generado, no una copia.
 * Se recorta del artefacto y se evalúa en Bun, que trae los mismos
 * DecompressionStream, Blob, atob y btoa que Deno.
 */
function loadHarnessCompress(): { gunzip: (input: unknown, options?: unknown) => Promise<string> } {
  const source = buildDenoUserWorkerSource("async function main() { return {}; }");
  const start = source.indexOf("const __DYPAI_GUNZIP_MAX_BYTES");
  const end = source.indexOf("function __dypaiRpc(");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("No se pudo recortar ctx.compress del harness generado.");
  }
  const factory = new Function(`${source.slice(start, end)}\nreturn __dypaiCompress;`);
  return factory() as { gunzip: (input: unknown, options?: unknown) => Promise<string> };
}

const spies: { mockRestore: () => void }[] = [];
afterEach(() => {
  while (spies.length) spies.pop()?.mockRestore();
});

describe("ctx.compress — runtime en proceso (VM)", () => {
  it("descomprime la muestra de aceptación del cliente", () => {
    const text = gunzipBounded(AMAZON_REPORT_GZ_BASE64);
    expect(text.startsWith('{"reportSpecification": {"reportType": "GET_BRAND_ANA')).toBe(true);
    expect(Buffer.byteLength(text)).toBe(567);
    expect(JSON.parse(text).dataByAsin).toHaveLength(2);
  });

  it("acepta base64, Uint8Array y ArrayBuffer", () => {
    const gz = gzipSync(Buffer.from("hola"));
    expect(gunzipBounded(gz.toString("base64"))).toBe("hola");
    expect(gunzipBounded(new Uint8Array(gz))).toBe("hola");
    expect(gunzipBounded(gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength))).toBe("hola");
  });

  it("devuelve base64 cuando se le pide bytes", () => {
    const out = gunzipBounded(gzipSync(Buffer.from("hola")).toString("base64"), { as: "bytes" });
    expect(Buffer.from(out, "base64").toString("utf8")).toBe("hola");
  });

  it("corta la bomba en el techo en vez de materializarla", () => {
    const bomb = gzipSync(Buffer.alloc(200 * MB, 0)).toString("base64");
    expect(() => gunzipBounded(bomb, { maxBytes: 1 * MB })).toThrow(/expands past the 1 MB limit/);
  });

  it("rechaza lo que no es gzip con un mensaje que se entiende", () => {
    expect(() => gunzipBounded(Buffer.from("no soy gzip").toString("base64")))
      .toThrow(/is not gzip/i);
    expect(isGzip(Buffer.from("no soy gzip"))).toBe(false);
  });

  it("trae un techo por defecto, no ilimitado", () => {
    expect(SANDBOX_GUNZIP_MAX_BYTES).toBeGreaterThan(0);
    expect(SANDBOX_GUNZIP_MAX_BYTES).toBeLessThanOrEqual(64 * MB);
  });
});

describe("ctx.compress — harness del isolate (código generado real)", () => {
  it("descomprime la muestra del cliente con DecompressionStream", async () => {
    const compress = loadHarnessCompress();
    const text = await compress.gunzip(AMAZON_REPORT_GZ_BASE64);
    expect(text.startsWith('{"reportSpecification": {"reportType": "GET_BRAND_ANA')).toBe(true);
    expect(JSON.parse(text).reportSpecification.reportType).toBe("GET_BRAND_ANALYTICS_MARKET_BASKET_REPORT");
  });

  it("corta la bomba por trozos, sin materializarla entera", async () => {
    const compress = loadHarnessCompress();
    const bomb = gzipSync(Buffer.alloc(200 * MB, 0)).toString("base64");
    await expect(compress.gunzip(bomb, { maxBytes: 1 * MB })).rejects.toThrow(/expands past the 1 MB limit/);
  });

  it("rechaza lo que no es gzip", async () => {
    const compress = loadHarnessCompress();
    await expect(compress.gunzip(btoa("no soy gzip"))).rejects.toThrow(/is not gzip/i);
  });

  it("el harness expone compress en ctx y no lo enruta por el puente RPC", () => {
    const source = buildDenoUserWorkerSource("async function main() { return {}; }");
    expect(source).toContain("compress: __dypaiCompress");
    // Si esto falla, alguien lo ha convertido en helper RPC y la descompresión
    // habría vuelto al proceso compartido.
    expect(source).not.toContain('call("compress"');
  });
});

describe("ctx.http — modo bytes", () => {
  const helpers = () => createSandboxHelpers({ sql: null as any, currentUser: null } as any);
  // IP pública literal: `dns.lookup` la resuelve sin salir a la red, así que la
  // guardia anti-SSRF hace su trabajo y el test no depende de internet.
  const URL_PUBLICA = "https://93.184.216.34/informe";

  it("no corrompe los bytes binarios, que es lo que hacía text()", async () => {
    // Bytes inválidos en UTF-8: es lo que rompe un gzip o un PDF.
    const payload = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe, 0x00, 0x80]);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(payload, { status: 200 }),
    );
    spies.push(fetchSpy);

    const result = await helpers().http.get(URL_PUBLICA, {
      responseType: "bytes",
    } as any) as { body: string; encoding: string; bytes: number };

    expect(result.encoding).toBe("base64");
    expect(result.bytes).toBe(payload.byteLength);
    expect(Buffer.from(result.body, "base64").equals(payload)).toBe(true);
  });

  it("sin responseType sigue devolviendo JSON como hasta ahora", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify({ reportId: "398004020692" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    spies.push(fetchSpy);

    const result = await helpers().http.get(URL_PUBLICA) as { body: any };
    expect(result.body.reportId).toBe("398004020692");
  });

  it("la cadena completa: descargar bytes y descomprimir", async () => {
    const report = JSON.stringify({ reportSpecification: { reportType: "GET_BRAND_ANALYTICS" } });
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(gzipSync(Buffer.from(report)), { status: 200 }),
    );
    spies.push(fetchSpy);

    const response = await helpers().http.get(URL_PUBLICA, {
      responseType: "bytes",
    } as any) as { body: string };

    expect(JSON.parse(gunzipBounded(response.body)).reportSpecification.reportType)
      .toBe("GET_BRAND_ANALYTICS");
  });
});

describe("ctx.compress — código de usuario real, a través del vm", () => {
  const contexto = (data: unknown) => ({ data, nodes: {}, user: null, env: {} });

  it("la prueba de aceptación del cliente, tal cual la escribiría él", async () => {
    const result = await executeCodeBlock(
      `async function main(data, ctx) {
         const texto = await ctx.compress.gunzip(data.gz);
         const informe = JSON.parse(texto);
         return {
           tipo: informe.reportSpecification.reportType,
           filas: informe.dataByAsin.length,
         };
       }`,
      contexto({ gz: AMAZON_REPORT_GZ_BASE64 }),
    );

    expect(result.output).toEqual({
      tipo: "GET_BRAND_ANALYTICS_MARKET_BASKET_REPORT",
      filas: 2,
    });
  });

  it("la bomba muere dentro del sandbox, con el motivo en el error", async () => {
    const bomb = gzipSync(Buffer.alloc(200 * MB, 0)).toString("base64");
    await expect(
      executeCodeBlock(
        `async function main(data, ctx) {
           return await ctx.compress.gunzip(data.gz, { maxBytes: 1048576 });
         }`,
        contexto({ gz: bomb }),
        { timeout: 20000 },
      ),
    ).rejects.toThrow(/expands past the 1 MB limit/);
  });

  it("no rompe al código que ya declara su propia variable 'compress'", async () => {
    // Por esto compress se expone sólo por ctx, igual que secrets.
    const result = await executeCodeBlock(
      `async function main(data, ctx) {
         const compress = "una variable mía de toda la vida";
         return { mia: compress, plataforma: typeof ctx.compress.gunzip };
       }`,
      contexto({}),
    );
    expect(result.output).toEqual({
      mia: "una variable mía de toda la vida",
      plataforma: "function",
    });
  });
});
