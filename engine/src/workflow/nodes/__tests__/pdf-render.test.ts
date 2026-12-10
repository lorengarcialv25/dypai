import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mockContext } from "./helpers";
import { runPdfRender, resolveVerifiedTenant, type PdfRenderDeps } from "../pdf-render/runner";
import { findMissingRequired, parsePdfRenderInput, sanitizeFilename } from "../pdf-render/validation";
import { classifyBucket, detectAssetKind, type PdfStoragePort } from "../pdf-render/storage";
import {
  computeDocKey,
  InMemoryAdmissionStore,
  InMemoryDocumentLockStore,
  InMemoryDocumentRegistry,
  PdfRendererClient,
  RedisAdmissionStore,
  sha256Hex,
  type PdfDocumentRecord,
  type PdfRendererConfig,
} from "../../../core/pdf-renderer";
import { requestConfigStorage, requestProjectIdStorage } from "../../../core/db";
import { getSettings } from "../../../core/config";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const PROJECT = "proj_1";
const ORG = "org_1";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF");

function config(overrides: Partial<PdfRendererConfig> = {}): PdfRendererConfig {
  return {
    enabled: true,
    allowedOrgs: new Set([ORG]),
    url: "http://renderer.test",
    token: "renderer-token",
    rendererVersion: "pdf-renderer/1.0.0+gotenberg/8.37.0",
    orgConcurrency: 2,
    globalConcurrency: 8,
    admissionWaitMs: 2_000,
    leaseTtlMs: 1_000,
    ...overrides,
  };
}

class FakeStorage implements PdfStoragePort {
  buckets = new Map<string, any>([["docs", { name: "docs", public: false, provider_bucket: "dypai-storage" }]]);
  objects = new Map<string, Uint8Array>([["brand/logo.png", PNG]]);
  uploads: string[] = [];
  deleted: string[] = [];
  signed: string[] = [];

  async getBucket(id: string) {
    const bucket = this.buckets.get(id);
    if (!bucket) throw Object.assign(new Error(`Bucket '${id}' not found`), { statusCode: 404 });
    return bucket;
  }
  async signDownload(bucket: string, name: string) {
    this.signed.push(`${bucket}/${name}`);
    if (!this.objects.has(`${bucket}/${name}`) && !this.uploads.includes(`${bucket}/${name}`)) {
      throw Object.assign(new Error(`Object '${name}' not found`), { statusCode: 404 });
    }
    return { signed_url: `https://storage.test/get/${bucket}/${name}` };
  }
  async signUpload(bucket: string, filename: string, _type: string, _size: number, prefix?: string) {
    const name = `${prefix}/${filename}`;
    return { upload_url: `https://storage.test/put/${bucket}/${name}`, method: "PUT", headers: {}, file_path: `${PROJECT}/${bucket}/${name}` };
  }
  async verifyUpload(bucket: string, filePath: string) {
    const name = filePath.slice(`${PROJECT}/${bucket}/`.length);
    this.uploads.push(`${bucket}/${name}`);
    return { name };
  }
  async deleteObject(bucket: string, name: string) {
    this.deleted.push(`${bucket}/${name}`);
    return {};
  }
}

type RendererHandler = (args: { request: any; assets: File[]; signal: AbortSignal; call: number }) => Promise<Response>;

function pdfResponse(bytes: Uint8Array = PDF, pages = 2) {
  return new Response(bytes, {
    headers: {
      "content-type": "application/pdf",
      "x-pdf-pages": String(pages),
      "x-pdf-sha256": sha256Hex(bytes),
      "x-renderer-version": "pdf-renderer/1.0.0+gotenberg/8.37.0",
    },
  });
}

function hang(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

interface Harness {
  deps: PdfRenderDeps;
  storage: FakeStorage;
  admission: InMemoryAdmissionStore;
  locks: InMemoryDocumentLockStore;
  registry: InMemoryDocumentRegistry;
  renderCalls: () => number;
  setRenderer: (handler: RendererHandler) => void;
  setPutHandler: (handler: (signal: AbortSignal) => Promise<Response>) => void;
  published: any[];
}

let fetchSpy: ReturnType<typeof spyOn> | undefined;

function harness(overrides: Partial<PdfRenderDeps> = {}): Harness {
  const storage = new FakeStorage();
  const admission = new InMemoryAdmissionStore();
  const locks = new InMemoryDocumentLockStore();
  const registry = new InMemoryDocumentRegistry();
  let renderer: RendererHandler = async () => pdfResponse();
  let putHandler: (signal: AbortSignal) => Promise<Response> = async () => new Response(null, { status: 200 });
  let calls = 0;
  const published: any[] = [];

  fetchSpy?.mockRestore();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: any, init: any = {}) => {
    const url = String(input);
    if (url === "http://renderer.test/v1/render") {
      calls += 1;
      const form = await new Response(init.body, { headers: init.headers }).formData();
      return renderer({
        request: JSON.parse(String(form.get("request"))),
        assets: form.getAll("asset") as File[],
        signal: init.signal,
        call: calls,
      });
    }
    if (url.startsWith("https://storage.test/get/")) {
      const bytes = storage.objects.get(url.slice("https://storage.test/get/".length));
      return bytes ? new Response(bytes) : new Response("missing", { status: 404 });
    }
    if (url.startsWith("https://storage.test/put/")) return putHandler(init.signal);
    throw new Error(`unexpected fetch ${url}`);
  }) as any);

  const deps: PdfRenderDeps = {
    config: () => config(),
    resolveTenant: () => ({ projectId: PROJECT, organizationId: ORG }),
    storage: () => storage,
    admission,
    locks,
    registry: () => registry,
    renderer: (c) => new PdfRendererClient({ url: c.url, token: c.token, expectedVersion: c.rendererVersion, random: () => 0 }),
    external: (fn) => fn(),
    onDocumentPublished: async (event) => { published.push(event); },
    renewEveryMs: 20,
    ...overrides,
  };
  return {
    deps, storage, admission, locks, registry, published,
    renderCalls: () => calls,
    setRenderer: (handler) => { renderer = handler; },
    setPutHandler: (handler) => { putHandler = handler; },
  };
}

function ctxFor(input: Record<string, any>, opts: { executionId?: string; stepId?: string; abortSignal?: AbortSignal } = {}) {
  const ctx = mockContext({
    operation: "render_html",
    template: "<h1>Factura {{factura.numero}}</h1><img src=\"logo.png\">",
    data: { factura: { numero: "F-2026-0142", total: 121 } },
    output_bucket: "docs",
    filename: "factura F-2026-0142.pdf",
    ...input,
  });
  ctx.context.currentUser = { id: "u1", role: "authenticated", execution_id: opts.executionId ?? "exec-1" };
  ctx.step = { id: opts.stepId ?? "make_pdf", node_type: "pdf_render" };
  ctx.abortSignal = opts.abortSignal;
  return ctx;
}

async function failure(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the node to fail");
}

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
});

// ─── Happy path ──────────────────────────────────────────────────────────────

describe("pdf_render — happy path", () => {
  it("renders, stores an immutable private object and returns the contract output", async () => {
    const h = harness();
    let seen: any;
    h.setRenderer(async ({ request, assets }) => {
      seen = { request, assets: assets.map((a) => a.name) };
      return pdfResponse();
    });
    const out = await runPdfRender(ctxFor({ assets: { "logo.png": { bucket: "brand", path: "logo.png" } }, signed_url: true }), h.deps);

    const docKey = computeDocKey({ projectId: PROJECT, executionId: "exec-1", stepId: "make_pdf" });
    expect(out).toMatchObject({
      ok: true,
      bucket: "docs",
      filename: "factura-F-2026-0142.pdf",
      size_bytes: PDF.byteLength,
      pages: 2,
      sha256: sha256Hex(PDF),
      reused: false,
    });
    expect(out.path).toMatch(new RegExp(`^pdf/${docKey.slice(0, 32)}/[0-9a-f-]{36}/factura-F-2026-0142\\.pdf$`));
    expect(out.signed_url).toStartWith("https://storage.test/get/docs/pdf/");
    expect(h.storage.uploads).toEqual([`docs/${out.path}`]);
    expect(h.storage.deleted).toEqual([]);

    expect(seen.assets).toEqual(["logo.png"]);
    expect(seen.request.template).toContain("{{factura.numero}}");
    expect(seen.request.options).toEqual({
      paper: "A4", landscape: false, margin_mm: { top: 15, right: 15, bottom: 15, left: 15 },
      locale: "es-ES", currency: "EUR", timezone: "Europe/Madrid",
    });
    expect(seen.request.budget_ms).toBeLessThanOrEqual(18_000);

    const row = await h.registry.get(PROJECT, docKey);
    expect(row?.path).toBe(out.path);
    expect(row?.rendererVersion).toContain("gotenberg");
    expect(h.published).toHaveLength(1);
    expect(h.published[0]).toMatchObject({ projectId: PROJECT, organizationId: ORG, reused: false, path: out.path });

    // Everything released.
    expect(h.admission.size).toBe(0);
    expect(h.locks.isLocked(`pdf:lock:${PROJECT}:${docKey}`)).toBe(false);
  });
});

// ─── Rollout gate & tenant ───────────────────────────────────────────────────

describe("pdf_render — flag, org and verified tenant", () => {
  it("PDF_DISABLED when the flag is off or the org is not allowed; nothing is called", async () => {
    for (const cfg of [config({ enabled: false }), config({ allowedOrgs: new Set(["other"]) })]) {
      const h = harness({ config: () => cfg });
      const error = await failure(runPdfRender(ctxFor({}), h.deps));
      expect(error.code).toBe("PDF_DISABLED");
      expect(h.renderCalls()).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  });

  it("`*` in the allowlist opens rendering to every organization", async () => {
    const h = harness({ config: () => config({ allowedOrgs: new Set(["*"]) }) });
    h.setRenderer(async () => pdfResponse());
    const out = await runPdfRender(ctxFor({}), h.deps);
    expect(out.ok).toBe(true);
    expect(h.renderCalls()).toBe(1);
  });

  it("PDF_UNAVAILABLE when enabled but the renderer is not configured (token or version missing)", async () => {
    for (const cfg of [config({ token: "" }), config({ rendererVersion: "" })]) {
      const h = harness({ config: () => cfg });
      expect((await failure(runPdfRender(ctxFor({}), h.deps))).code).toBe("PDF_UNAVAILABLE");
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  });

  it("takes project/org only from the verified request config and fails closed without it", () => {
    expect(() => resolveVerifiedTenant()).toThrow("PDF_DISABLED");
    const projectId = getSettings().PROJECT_ID; // dedicated test engine: its own project only
    const verified = { project_id: projectId, organization_id: "org_9" } as any;
    expect(requestConfigStorage.run(verified, () => resolveVerifiedTenant())).toEqual({ projectId, organizationId: "org_9" });
    expect(() => requestConfigStorage.run({ ...verified, project_id: "another_project" }, () => resolveVerifiedTenant())).toThrow("PDF_DISABLED");
    // A request bound to another project never borrows this config.
    expect(() => requestProjectIdStorage.run("someone_else", () => requestConfigStorage.run(verified, () => resolveVerifiedTenant()))).toThrow("PDF_DISABLED");
    // Missing org ⇒ cannot check the allowlist ⇒ refused.
    expect(() => requestConfigStorage.run({ project_id: projectId } as any, () => resolveVerifiedTenant())).toThrow("PDF_DISABLED");
  });
});

// ─── Validation & limits ─────────────────────────────────────────────────────

describe("pdf_render — validation before any I/O", () => {
  const cases: Array<[string, Record<string, any>, string]> = [
    ["template missing", { template: undefined }, "PDF_INPUT_INVALID"],
    ["template not a string", { template: { html: 1 } }, "PDF_INPUT_INVALID"],
    ["template > 256 KB", { template: "x".repeat(256 * 1024 + 1) }, "PDF_INPUT_TOO_LARGE"],
    ["header > 64 KB", { header_template: "x".repeat(64 * 1024 + 1) }, "PDF_INPUT_TOO_LARGE"],
    ["footer > 64 KB", { footer_template: "é".repeat(32 * 1024 + 1) }, "PDF_INPUT_TOO_LARGE"],
    ["data not an object", { data: [1, 2] }, "PDF_INPUT_INVALID"],
    ["data > 1 MB", { data: { blob: "x".repeat(1024 * 1024) } }, "PDF_INPUT_TOO_LARGE"],
    ["data deeper than 16", { data: JSON.parse(`${'{"a":'.repeat(17)}1${"}".repeat(17)}`) }, "PDF_INPUT_TOO_LARGE"],
    ["array > 5000", { data: { rows: Array.from({ length: 5_001 }, (_, i) => i) } }, "PDF_INPUT_TOO_LARGE"],
    ["more than 10 assets", { assets: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`a${i}.png`, { bucket: "brand", path: "logo.png" }])) }, "PDF_INPUT_TOO_LARGE"],
    ["reserved asset name", { assets: { "index.html": { bucket: "brand", path: "logo.png" } } }, "PDF_INPUT_INVALID"],
    ["asset name with path", { assets: { "img/logo.png": { bucket: "brand", path: "logo.png" } } }, "PDF_INPUT_INVALID"],
    ["asset with extra keys", { assets: { "logo.png": { bucket: "brand", path: "logo.png", url: "http://x" } } }, "PDF_INPUT_INVALID"],
    ["asset path traversal", { assets: { "logo.png": { bucket: "brand", path: "../other/logo.png" } } }, "PDF_INPUT_INVALID"],
    ["document_key > 200", { document_key: "k".repeat(201) }, "PDF_INPUT_TOO_LARGE"],
    ["output_bucket missing", { output_bucket: undefined }, "PDF_INPUT_INVALID"],
    ["paper", { paper: "A3" }, "PDF_INPUT_INVALID"],
    ["margin out of range", { margin_mm: { top: 51 } }, "PDF_INPUT_INVALID"],
    ["margin unknown side", { margin_mm: { inner: 5 } }, "PDF_INPUT_INVALID"],
    ["locale", { locale: "not a locale!" }, "PDF_INPUT_INVALID"],
    ["currency", { currency: "EURO" }, "PDF_INPUT_INVALID"],
    ["timezone", { timezone: "Mars/Olympus" }, "PDF_INPUT_INVALID"],
    ["filename without usable chars", { filename: "///.pdf" }, "PDF_INPUT_INVALID"],
    ["operation", { operation: "render_docx" }, "PDF_INPUT_INVALID"],
    ["required not a list", { required: "factura.numero" }, "PDF_INPUT_INVALID"],
    ["required prototype path", { required: ["__proto__.x"] }, "PDF_INPUT_INVALID"],
  ];
  for (const [name, input, code] of cases) {
    it(`${name} ⇒ ${code}`, async () => {
      const h = harness();
      const error = await failure(runPdfRender(ctxFor(input), h.deps));
      expect(error.code).toBe(code);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(h.admission.size).toBe(0);
    });
  }

  it("required: lists every missing path (null, undefined, \"\") before rendering", async () => {
    const h = harness();
    const error = await failure(runPdfRender(ctxFor({
      data: { alumno: { nombre: "Ana", dni: "" }, fecha: null, lineas: [{ importe: 0 }] },
      required: ["alumno.nombre", "alumno.dni", "fecha", "lugar", "lineas.0.importe", "lineas.1.importe"],
    }), h.deps));
    expect(error.code).toBe("PDF_REQUIRED_MISSING");
    expect(error.details.missing).toEqual(["alumno.dni", "fecha", "lugar", "lineas.1.importe"]);
    expect(h.renderCalls()).toBe(0);
  });

  it("data exactly 16 levels deep is accepted", () => {
    const data = JSON.parse(`${'{"a":'.repeat(16)}1${"}".repeat(16)}`);
    expect(parsePdfRenderInput({ template: "x", output_bucket: "docs", data }).data).toEqual(data);
  });

  it("missing-path lookup ignores inherited properties", () => {
    expect(findMissingRequired({}, ["toString", "constructor"])).toEqual(["toString", "constructor"]);
  });

  it("filename is sanitized to the contract pattern", () => {
    expect(sanitizeFilename(undefined)).toBe("documento.pdf");
    expect(sanitizeFilename("Factura nº 1/2026 (copia).PDF")).toBe("Factura-n-1-2026-copia.pdf");
    expect(sanitizeFilename("justificante..final.pdf")).toBe("justificante.final.pdf");
    expect(sanitizeFilename("Ñandú ácido")).toBe("Nandu-acido.pdf");
    expect(sanitizeFilename("a".repeat(300))).toMatch(/^a{96}\.pdf$/);
  });

  it("accepts defaults and JSON-string inputs produced by template resolution", () => {
    const parsed = parsePdfRenderInput({
      template: "<p>x</p>", output_bucket: "docs", data: "{\"a\":1}", margin_mm: { top: "10" },
      landscape: "true", required: "[\"a\"]", currency: "usd",
    });
    expect(parsed.data).toEqual({ a: 1 });
    expect(parsed.options.margin_mm).toEqual({ top: 10, right: 15, bottom: 15, left: 15 });
    expect(parsed.options.landscape).toBe(true);
    expect(parsed.options.currency).toBe("USD");
    expect(parsed.required).toEqual(["a"]);
    expect(parsed.header).toBeNull();
  });
});

// ─── Output bucket ───────────────────────────────────────────────────────────

describe("pdf_render — output bucket must be private", () => {
  it("refuses public, unknown and missing buckets", async () => {
    const variants: Array<[any, string]> = [
      [{ name: "docs", public: true }, "is public"],
      [{ name: "docs", public: false, provider_bucket: "dypai-public-storage" }, "is public"],
      [{ name: "docs" }, "Could not confirm"],
      [undefined, "does not exist"],
    ];
    for (const [bucket, message] of variants) {
      const h = harness();
      if (bucket) h.storage.buckets.set("docs", bucket); else h.storage.buckets.delete("docs");
      const error = await failure(runPdfRender(ctxFor({}), h.deps));
      expect(error.code).toBe("PDF_INPUT_INVALID");
      expect(error.message).toContain(message);
      expect(h.renderCalls()).toBe(0);
    }
    expect(classifyBucket({ public: false })).toBe("private");
    expect(classifyBucket({ public: "false" })).toBe("private");
    expect(classifyBucket(null)).toBe("unknown");
  });
});

// ─── Assets ──────────────────────────────────────────────────────────────────

describe("pdf_render — assets", () => {
  it("absent asset ⇒ PDF_ASSET_ERROR naming it", async () => {
    const h = harness();
    const error = await failure(runPdfRender(ctxFor({ assets: { "logo.png": { bucket: "brand", path: "nope.png" } } }), h.deps));
    expect(error.code).toBe("PDF_ASSET_ERROR");
    expect(error.details.asset).toBe("logo.png");
    expect(h.admission.size).toBe(0);
  });

  it("type not allowed (detected from bytes) ⇒ PDF_ASSET_ERROR", async () => {
    const h = harness();
    h.storage.objects.set("brand/evil.png", new TextEncoder().encode("<html><script>x</script></html>"));
    const error = await failure(runPdfRender(ctxFor({ assets: { "logo.png": { bucket: "brand", path: "evil.png" } } }), h.deps));
    expect(error.code).toBe("PDF_ASSET_ERROR");
    expect(error.message).toContain("not a PNG, JPEG, SVG or WebP");
  });

  it("over 5 MB total ⇒ PDF_ASSET_ERROR, stops reading", async () => {
    const h = harness();
    const big = new Uint8Array(3 * 1024 * 1024);
    big.set(PNG);
    h.storage.objects.set("brand/a.png", big);
    h.storage.objects.set("brand/b.png", big);
    const error = await failure(runPdfRender(ctxFor({
      assets: { "a.png": { bucket: "brand", path: "a.png" }, "b.png": { bucket: "brand", path: "b.png" } },
    }), h.deps));
    expect(error.code).toBe("PDF_ASSET_ERROR");
    expect(error.message).toContain("5 MB");
    expect(h.renderCalls()).toBe(0);
  });

  it("detects png, jpeg, webp and svg (with prolog)", () => {
    expect(detectAssetKind(PNG)).toBe("png");
    expect(detectAssetKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(detectAssetKind(new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "))).toBe("webp");
    expect(detectAssetKind(new TextEncoder().encode("﻿<?xml version=\"1.0\"?>\n<!-- logo -->\n<svg xmlns=\"x\"></svg>"))).toBe("svg");
    expect(detectAssetKind(new TextEncoder().encode("<html></html>"))).toBeNull();
  });
});

// ─── Deadline, cancellation, leases, release ─────────────────────────────────

describe("pdf_render — deadline, cancellation and leases", () => {
  it("the absolute deadline cuts an in-flight external wait ⇒ PDF_TIMEOUT, and releases", async () => {
    const h = harness({ deadlineMs: 300 });
    fetchSpy?.mockRestore();
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((_url: any, init: any) => hang(init.signal)) as any);
    const started = Date.now();
    const error = await failure(runPdfRender(ctxFor({ assets: { "logo.png": { bucket: "brand", path: "logo.png" } } }), h.deps));
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(h.admission.size).toBe(0);
  });

  it("without enough budget left the renderer is not called ⇒ PDF_TIMEOUT", async () => {
    const h = harness({ deadlineMs: 4_000 });
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(h.renderCalls()).toBe(0);
  });

  it("workflow cancellation propagates its own reason and releases slot and lock", async () => {
    const h = harness();
    const controller = new AbortController();
    h.setRenderer(async ({ signal }) => {
      setTimeout(() => controller.abort(new Error("Workflow cancelled by user")), 10);
      return hang(signal);
    });
    const error = await failure(runPdfRender(ctxFor({}, { abortSignal: controller.signal }), h.deps));
    expect(error.message).toBe("Workflow cancelled by user");
    expect(h.admission.size).toBe(0);
    expect(await h.registry.get(PROJECT, computeDocKey({ projectId: PROJECT, executionId: "exec-1", stepId: "make_pdf" }))).toBeNull();
  });

  it("renderer error releases slot and lock", async () => {
    const h = harness();
    h.setRenderer(async () => new Response(JSON.stringify({ error: { code: "template_too_expensive", message: "Too many iterations" } }), { status: 422 }));
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_TEMPLATE_TOO_EXPENSIVE");
    expect(h.admission.size).toBe(0);
    const docKey = computeDocKey({ projectId: PROJECT, executionId: "exec-1", stepId: "make_pdf" });
    expect(h.locks.isLocked(`pdf:lock:${PROJECT}:${docKey}`)).toBe(false);
  });

  it("503 from the renderer is retried once inside the node", async () => {
    const h = harness();
    h.setRenderer(async ({ call }) => (call === 1
      ? new Response(JSON.stringify({ error: { code: "busy" } }), { status: 503 })
      : pdfResponse()));
    const out = await runPdfRender(ctxFor({}), h.deps);
    expect(out.ok).toBe(true);
    expect(h.renderCalls()).toBe(2);
  });

  it("losing the admission lease aborts the render ⇒ PDF_UNAVAILABLE, nothing published", async () => {
    const h = harness();
    let rendererAborted = false;
    h.setRenderer(async ({ signal }) => {
      signal.addEventListener("abort", () => { rendererAborted = true; });
      for (const id of [...(h.admission as any).holders.keys()]) h.admission.expire(id);
      return hang(signal);
    });
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_UNAVAILABLE");
    expect(error.details.reason).toBe("lease_lost");
    expect(rendererAborted).toBe(true);
    expect(h.registry.rows.size).toBe(0);
    expect(h.storage.uploads).toEqual([]);
  });

  it("Redis down ⇒ PDF_UNAVAILABLE before any asset or render", async () => {
    const h = harness({ admission: new RedisAdmissionStore(() => null) });
    const error = await failure(runPdfRender(ctxFor({ assets: { "logo.png": { bucket: "brand", path: "logo.png" } } }), h.deps));
    expect(error.code).toBe("PDF_UNAVAILABLE");
    expect(h.renderCalls()).toBe(0);
    expect(h.storage.signed).toEqual([]);
  });

  it("org limit: a third concurrent render of the same org waits, then gets PDF_BUSY", async () => {
    const h = harness({ config: () => config({ admissionWaitMs: 200 }) });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.setRenderer(async () => {
      await gate;
      return pdfResponse();
    });
    const a = runPdfRender(ctxFor({}, { executionId: "e-a" }), h.deps);
    const b = runPdfRender(ctxFor({}, { executionId: "e-b" }), h.deps);
    await Bun.sleep(30);
    const error = await failure(runPdfRender(ctxFor({}, { executionId: "e-c" }), h.deps));
    expect(error.code).toBe("PDF_BUSY");
    expect(error.details.scope).toBe("organization");
    release();
    await Promise.all([a, b]);
    expect(h.admission.size).toBe(0);
  });
});

// ─── Idempotency ─────────────────────────────────────────────────────────────

describe("pdf_render — document identity and idempotency", () => {
  it("a retry of the same execution reuses the stored PDF (no second render)", async () => {
    const h = harness();
    const first = await runPdfRender(ctxFor({}), h.deps);
    const second = await runPdfRender(ctxFor({}), h.deps);
    expect(second.reused).toBe(true);
    expect(second.path).toBe(first.path);
    expect(h.renderCalls()).toBe(1);
  });

  it("a new execution creates a new document", async () => {
    const h = harness();
    const first = await runPdfRender(ctxFor({}, { executionId: "exec-1" }), h.deps);
    const second = await runPdfRender(ctxFor({}, { executionId: "exec-2" }), h.deps);
    expect(second.reused).toBe(false);
    expect(second.path).not.toBe(first.path);
    expect(h.renderCalls()).toBe(2);
  });

  it("document_key dedupes across executions; same key with different data ⇒ PDF_DOCUMENT_CONFLICT", async () => {
    const h = harness();
    const first = await runPdfRender(ctxFor({ document_key: "F-2026-0142" }, { executionId: "e1" }), h.deps);
    const again = await runPdfRender(ctxFor({ document_key: "F-2026-0142" }, { executionId: "e2" }), h.deps);
    expect(again).toMatchObject({ reused: true, path: first.path });
    const error = await failure(runPdfRender(ctxFor({
      document_key: "F-2026-0142",
      data: { factura: { numero: "F-2026-0142", total: 999 } },
    }, { executionId: "e3" }), h.deps));
    expect(error.code).toBe("PDF_DOCUMENT_CONFLICT");
    expect(h.renderCalls()).toBe(1);
  });

  it("an asset changed under the same path ⇒ different fingerprint ⇒ conflict for the same key", async () => {
    const h = harness();
    const input = { document_key: "logo-doc", assets: { "logo.png": { bucket: "brand", path: "logo.png" } } };
    await runPdfRender(ctxFor(input, { executionId: "e1" }), h.deps);
    h.storage.objects.set("brand/logo.png", new Uint8Array([...PNG, 99]));
    const error = await failure(runPdfRender(ctxFor(input, { executionId: "e2" }), h.deps));
    expect(error.code).toBe("PDF_DOCUMENT_CONFLICT");
  });

  it("two concurrent creators of the same document ⇒ one render, one winner", async () => {
    const h = harness();
    h.setRenderer(async () => {
      await Bun.sleep(80);
      return pdfResponse();
    });
    const [a, b] = await Promise.all([runPdfRender(ctxFor({}), h.deps), runPdfRender(ctxFor({}), h.deps)]);
    expect(a.path).toBe(b.path);
    expect([a.reused, b.reused].sort()).toEqual([false, true]);
    expect(h.renderCalls()).toBe(1);
    expect(h.registry.rows.size).toBe(1);
  });

  it("losing the insert race reuses an identical winner and deletes its own attempt", async () => {
    const h = harness();
    const winnerPath = "pdf/" + "0".repeat(32) + "/99999999-9999-4999-8999-999999999999/factura-F-2026-0142.pdf";
    const racing = h.registry;
    const original = racing.insertIfAbsent.bind(racing);
    racing.insertIfAbsent = async (record: PdfDocumentRecord) => {
      await original({ ...record, path: winnerPath }); // another creator won first, same content
      return original(record);
    };
    const out = await runPdfRender(ctxFor({}), h.deps);
    expect(out).toMatchObject({ reused: true, path: winnerPath });
    expect(h.storage.deleted).toHaveLength(1);
    expect(h.storage.deleted[0]).not.toContain("99999999");
  });

  it("losing the insert race to different content ⇒ conflict, winner untouched", async () => {
    const h = harness();
    const racing = h.registry;
    const original = racing.insertIfAbsent.bind(racing);
    racing.insertIfAbsent = async (record: PdfDocumentRecord) => {
      await original({ ...record, fingerprint: "someone-else", path: "pdf/x/winner.pdf" });
      return original(record);
    };
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_DOCUMENT_CONFLICT");
    const row = [...h.registry.rows.values()][0];
    expect(row.path).toBe("pdf/x/winner.pdf");
  });

  it("a creator whose lock lease expires during the PUT and finishes after the new owner never overwrites it", async () => {
    const h = harness();
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
    let putCalls = 0;
    h.setPutHandler(async () => {
      putCalls += 1;
      if (putCalls === 1) await putGate; // creator A stalls in its upload (does not observe the abort)
      return new Response(null, { status: 200 });
    });
    const docKey = computeDocKey({ projectId: PROJECT, documentKey: "F-1", stepId: "make_pdf" });
    const lockKey = `pdf:lock:${PROJECT}:${docKey}`;

    const a = failure(runPdfRender(ctxFor({ document_key: "F-1" }, { executionId: "a" }), h.deps));
    while (putCalls === 0) await Bun.sleep(5);
    h.locks.expire(lockKey); // A's lease is gone (e.g. the pod stalled)
    const b = await runPdfRender(ctxFor({ document_key: "F-1" }, { executionId: "b" }), h.deps);
    await Bun.sleep(80); // A's renewal notices the lost lease while still stuck in the PUT
    releasePut();
    const errorA = await a; // A gave up without waiting for its stuck PUT

    expect(errorA.code).toBe("PDF_UNAVAILABLE");
    const row = await h.registry.get(PROJECT, docKey);
    expect(row?.path).toBe(b.path);
    expect(h.storage.deleted.some((name) => name !== `docs/${b.path}`)).toBe(true);
    expect(h.storage.deleted).not.toContain(`docs/${b.path}`);
  });

  it("upload done but the publish hook failed ⇒ the next retry recovers without re-rendering", async () => {
    let failOnce = true;
    const events: any[] = [];
    const h = harness({
      onDocumentPublished: async (event) => {
        events.push(event);
        if (failOnce) {
          failOnce = false;
          throw new Error("ledger down");
        }
      },
    });
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_UNAVAILABLE");
    const out = await runPdfRender(ctxFor({}), h.deps);
    expect(out.reused).toBe(true);
    expect(h.renderCalls()).toBe(1);
    expect(events.map((event) => event.reused)).toEqual([false, true]);
    expect(h.storage.deleted).toEqual([]); // the registered object is never deleted
  });
});


// ─── Review round 1: uncertain publication (B1), deadline (I3), version (I8) ──

describe("pdf_render — uncertain registration never deletes a possible winner (B1)", () => {
  function lossyInsert(h: Harness, mode: "commit_then_throw" | "throw_without_commit") {
    const original = h.registry.insertIfAbsent.bind(h.registry);
    h.registry.insertIfAbsent = async (record: PdfDocumentRecord) => {
      if (mode === "commit_then_throw") await original(record);
      throw new Error("Connection terminated unexpectedly");
    };
  }

  it("commit done, response lost ⇒ confirmed by re-reading: success, object kept", async () => {
    const h = harness();
    lossyInsert(h, "commit_then_throw");
    const out = await runPdfRender(ctxFor({}), h.deps);
    const row = [...h.registry.rows.values()][0];
    expect(out).toMatchObject({ reused: false, path: row.path });
    expect(h.storage.deleted).toEqual([]);
    const again = await runPdfRender(ctxFor({}), h.deps);
    expect(again).toMatchObject({ reused: true, path: row.path });
  });

  it("commit done, response lost and the re-read also fails ⇒ node fails but the object is kept", async () => {
    const h = harness();
    lossyInsert(h, "commit_then_throw");
    const originalGet = h.registry.get.bind(h.registry);
    let gets = 0;
    h.registry.get = async (...args: Parameters<typeof originalGet>) => {
      gets += 1;
      if (gets > 1) throw new Error("db down");
      return originalGet(...args);
    };
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_UNAVAILABLE");
    const row = [...h.registry.rows.values()][0];
    expect(row).toBeDefined();
    expect(h.storage.deleted).toEqual([]);
    expect(h.storage.uploads).toEqual([`docs/${row.path}`]);
  });

  it("insert failed and no row is visible ⇒ still uncertain, object left for the cleanup job", async () => {
    const h = harness();
    lossyInsert(h, "throw_without_commit");
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_UNAVAILABLE");
    expect(h.storage.deleted).toEqual([]);
  });

  it("insert failed and another object is the winner ⇒ ours is deleted", async () => {
    const h = harness();
    const original = h.registry.insertIfAbsent.bind(h.registry);
    h.registry.insertIfAbsent = async (record: PdfDocumentRecord) => {
      await original({ ...record, path: "pdf/other/winner.pdf" });
      throw new Error("Connection terminated unexpectedly");
    };
    await failure(runPdfRender(ctxFor({}), h.deps));
    expect(h.storage.deleted).toHaveLength(1);
    expect(h.storage.deleted[0]).not.toContain("pdf/other/winner.pdf");
    expect([...h.registry.rows.values()][0].path).toBe("pdf/other/winner.pdf");
  });
});

describe("pdf_render — the deadline cuts waits that ignore the signal (I3)", () => {
  it("a slow getBucket that never looks at the signal ⇒ PDF_TIMEOUT on time, nothing else runs", async () => {
    const h = harness({ deadlineMs: 50 });
    h.storage.getBucket = async (id: string) => {
      await Bun.sleep(400);
      return { name: id, public: false };
    };
    const started = Date.now();
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(300);
    expect(h.admission.size).toBe(0);
    expect(h.renderCalls()).toBe(0);
  });

  it("a registry insert that hangs past the deadline ⇒ PDF_TIMEOUT, leases released, object kept, retry reuses", async () => {
    const h = harness({ deadlineMs: 7_000 });
    const original = h.registry.insertIfAbsent.bind(h.registry);
    let finishInsert!: () => void;
    const late = new Promise<void>((resolve) => { finishInsert = resolve; });
    h.registry.insertIfAbsent = async (record: PdfDocumentRecord) => {
      await late; // ignores any signal, like a stuck SQL call
      return original(record);
    };
    let renewals = 0;
    const renew = h.admission.renew.bind(h.admission);
    h.admission.renew = async (...args: Parameters<typeof renew>) => {
      renewals += 1;
      return renew(...args);
    };

    const started = Date.now();
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(7_600);
    expect(h.admission.size).toBe(0);
    expect(h.storage.deleted).toEqual([]); // outcome unknown: never delete

    const renewalsAtFailure = renewals;
    await Bun.sleep(80);
    expect(renewals).toBe(renewalsAtFailure); // leases stopped renewing

    // The abandoned insert lands late and becomes the winner; the retry reuses it.
    h.registry.insertIfAbsent = original;
    finishInsert();
    await Bun.sleep(10);
    const retry = await runPdfRender(ctxFor({}), { ...h.deps, deadlineMs: 25_000 });
    expect(retry.reused).toBe(true);
    expect(h.renderCalls()).toBe(1);
  }, 15_000);

  it("never returns success after the deadline even if the last step completes late", async () => {
    const h = harness({ deadlineMs: 7_000 });
    h.deps.onDocumentPublished = async () => { await Bun.sleep(8_000); };
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(h.storage.deleted).toEqual([]); // registered winner is never deleted
  }, 15_000);
});

describe("pdf_render — effective renderer version in the fingerprint (I8)", () => {
  it("a new PDF_RENDERER_VERSION invalidates reuse for the same key on purpose", async () => {
    let version = "pdf-renderer/1.0.0+gotenberg/8.37.0";
    const h = harness();
    h.deps.config = () => config({ rendererVersion: version });
    await runPdfRender(ctxFor({ document_key: "F-9" }, { executionId: "e1" }), h.deps);
    const same = await runPdfRender(ctxFor({ document_key: "F-9" }, { executionId: "e2" }), h.deps);
    expect(same.reused).toBe(true);
    version = "pdf-renderer/1.0.1+gotenberg/8.37.0";
    const error = await failure(runPdfRender(ctxFor({ document_key: "F-9" }, { executionId: "e3" }), h.deps));
    expect(error.code).toBe("PDF_DOCUMENT_CONFLICT");
  });

  it("a served version different from the configured one is never published (retryable)", async () => {
    const h = harness();
    h.deps.config = () => config({ rendererVersion: "pdf-renderer/2.0.0+gotenberg/8.38.0" });
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_UNAVAILABLE");
    expect(error.retryable).toBe(true);
    expect(error.details.reason).toBe("renderer_version_mismatch");
    expect(error.message).not.toContain("2.0.0"); // detail goes to the log only
    expect(h.renderCalls()).toBe(2); // one retry: another replica may already serve it
    expect(h.storage.uploads).toEqual([]);
    expect(h.registry.rows.size).toBe(0);
  });

  it("during a rollout the retry can land on a replica with the configured version", async () => {
    const h = harness();
    h.setRenderer(async ({ call }) => {
      const response = pdfResponse();
      if (call === 1) response.headers.set("x-renderer-version", "pdf-renderer/0.9.0+gotenberg/8.37.0");
      return response;
    });
    const out = await runPdfRender(ctxFor({}), h.deps);
    expect(out.ok).toBe(true);
    expect(h.renderCalls()).toBe(2);
    expect([...h.registry.rows.values()][0].rendererVersion).toBe("pdf-renderer/1.0.0+gotenberg/8.37.0");
  });
});

describe("pdf_render — leases granted after giving up are released (N3)", () => {
  it("deadline 20 ms, admission granted at 100 ms ⇒ the slot is free right after", async () => {
    const h = harness({ deadlineMs: 20 });
    const grant = h.admission.tryAcquire.bind(h.admission);
    h.admission.tryAcquire = async (request) => {
      await Bun.sleep(100); // Redis answers late, ignoring any signal
      return grant(request);
    };
    const started = Date.now();
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(80);
    await Bun.sleep(130); // the late grant lands here…
    expect(h.admission.size).toBe(0); // …and is released at once, not after its TTL
  });

  it("a document lock granted after cancellation is released at once", async () => {
    const h = harness();
    const controller = new AbortController();
    const grant = h.locks.tryLock.bind(h.locks);
    let lockKey = "";
    h.locks.tryLock = async (key, token, ttl) => {
      lockKey = key;
      controller.abort(new Error("Workflow cancelled by user"));
      await Bun.sleep(100);
      return grant(key, token, ttl);
    };
    const error = await failure(runPdfRender(ctxFor({}, { abortSignal: controller.signal }), h.deps));
    expect(error.message).toBe("Workflow cancelled by user");
    await Bun.sleep(130);
    expect(h.locks.isLocked(lockKey)).toBe(false);
    expect(h.admission.size).toBe(0);
  });
});

describe("pdf_render — nothing runs past the deadline (N4)", () => {
  it("insert and re-read both stuck ⇒ error at the deadline, object kept (no synchronous reconciliation)", async () => {
    const deadline = 6_800;
    const h = harness({ deadlineMs: deadline });
    const get = h.registry.get.bind(h.registry);
    let gets = 0;
    h.registry.get = async (...args: Parameters<typeof get>) => {
      gets += 1;
      if (gets > 1) await new Promise(() => {}); // stuck, ignores signals
      return get(...args);
    };
    h.registry.insertIfAbsent = () => new Promise(() => {}); // stuck, ignores signals
    const started = Date.now();
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    const overrun = Date.now() - started - deadline;
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(overrun).toBeLessThan(300);
    expect(gets).toBe(1); // no re-read after the abort
    expect(h.storage.deleted).toEqual([]);
    expect(h.admission.size).toBe(0);
  }, 15_000);

  it("insert fails with budget left ⇒ the re-read is bounded by that budget", async () => {
    const deadline = 6_800;
    const h = harness({ deadlineMs: deadline });
    const get = h.registry.get.bind(h.registry);
    let gets = 0;
    h.registry.get = async (...args: Parameters<typeof get>) => {
      gets += 1;
      if (gets > 1) await new Promise(() => {});
      return get(...args);
    };
    h.registry.insertIfAbsent = async () => { throw new Error("Connection terminated unexpectedly"); };
    const started = Date.now();
    const error = await failure(runPdfRender(ctxFor({}), h.deps));
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(Date.now() - started - deadline).toBeLessThan(300);
    expect(gets).toBe(2);
    expect(h.storage.deleted).toEqual([]);
  }, 15_000);

  it("hands the deadline and signal to the work-slot wrapper", async () => {
    const seen: Array<{ signal: AbortSignal; deadlineAt: number }> = [];
    const h = harness({ external: (fn, options) => { seen.push(options); return fn(); } });
    const before = Date.now();
    await runPdfRender(ctxFor({}), h.deps);
    expect(seen.length).toBeGreaterThan(5);
    for (const options of seen) {
      expect(options.signal).toBeInstanceOf(AbortSignal);
      expect(options.deadlineAt).toBeGreaterThanOrEqual(before + 25_000 - 50);
      expect(options.deadlineAt).toBeLessThanOrEqual(Date.now() + 25_000);
    }
  });
});

describe("pdf_render — default ledger hook (I5)", () => {
  it("is wired by default", async () => {
    const { defaultPdfRenderDeps, recordPublishedInLedger } = await import("../pdf-render/runner");
    expect(defaultPdfRenderDeps().onDocumentPublished).toBe(recordPublishedInLedger);
  });

  it("passes the identity the ledger needs and is called for fresh and reused results", async () => {
    const events: any[] = [];
    const h = harness({ onDocumentPublished: async (event, options) => { events.push({ event, options }); } });
    await runPdfRender(ctxFor({}), h.deps);
    await runPdfRender(ctxFor({}), h.deps);
    expect(events.map((e) => e.event.reused)).toEqual([false, true]);
    expect(events[0].event).toMatchObject({ organizationId: ORG, projectId: PROJECT, executionId: "exec-1", nodeId: "make_pdf" });
    expect(events[0].event.docKey).toBe(events[1].event.docKey);
    expect(events[0].options.timeoutMs).toBeGreaterThan(0);
  });
});

// ─── Real PostgreSQL (opt-in, see pdf-renderer-postgres.integration.test.ts) ──

const pgUrl = process.env.PDF_RENDER_TEST_DATABASE_URL;
const pgLocal = Boolean(pgUrl && /^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost)(:\d+)?\/pdf_render_test$/.test(pgUrl));

describe.skipIf(!pgLocal)("pdf_render — real registry and real ledger writer", () => {
  it("meters the winner once, recovers a failed ledger write on retry, never on reuse", async () => {
    const postgres = (await import("postgres")).default;
    const { PostgresDocumentRegistry, recordManagedPdfRender } = await import("../../../core/pdf-renderer");
    const sql = postgres(pgUrl!, { max: 4, onnotice: () => {} });
    try {
      await sql.unsafe(`
        DROP SCHEMA IF EXISTS system CASCADE; CREATE SCHEMA system;
        DROP TABLE IF EXISTS public.organization_usage_ledger;
        CREATE TABLE public.organization_usage_ledger (
          id BIGSERIAL PRIMARY KEY, organization_id UUID NOT NULL, project_id UUID, metric_code TEXT NOT NULL,
          quantity NUMERIC(18, 6) NOT NULL DEFAULT 0, quantity_unit TEXT NOT NULL DEFAULT 'seconds', project_class TEXT,
          recorded_at TIMESTAMP NOT NULL DEFAULT NOW(), source TEXT NOT NULL DEFAULT 'system',
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb, polar_sync_status TEXT);
      `);
      const project = "33333333-3333-4333-8333-333333333333";
      const org = "44444444-4444-4444-8444-444444444444";
      let failNext = true;
      const h = harness({
        resolveTenant: () => ({ projectId: project, organizationId: org }),
        config: () => ({ ...config(), allowedOrgs: new Set([org]) }),
        registry: () => new PostgresDocumentRegistry(sql as any),
        onDocumentPublished: async (event, options) => {
          if (failNext) {
            failNext = false;
            throw new Error("control plane unreachable");
          }
          await recordManagedPdfRender(sql as any, { ...event, subscriptionPlan: "pro" }, options);
        },
      });

      const first = await failure(runPdfRender(ctxFor({}), h.deps));
      expect(first.code).toBe("PDF_UNAVAILABLE");
      const retry = await runPdfRender(ctxFor({}), h.deps); // same execution: reuse + recover ledger
      expect(retry.reused).toBe(true);
      const again = await runPdfRender(ctxFor({}), h.deps); // further reuse: no new row
      expect(again.reused).toBe(true);
      const other = await runPdfRender(ctxFor({}, { executionId: "exec-2" }), h.deps); // new document
      expect(other.reused).toBe(false);

      const rows = await sql`SELECT metadata->>'doc_key' AS doc_key, metadata->>'path' AS path FROM public.organization_usage_ledger ORDER BY id`;
      expect(rows).toHaveLength(2);
      expect(rows[0].path).toBe(retry.path);
      expect(rows[1].path).toBe(other.path);
      expect(h.renderCalls()).toBe(2);
      const winners = await sql`SELECT count(*)::int AS n FROM system.pdf_documents`;
      expect(winners[0].n).toBe(2);
    } finally {
      await sql.end();
    }
  });
});
