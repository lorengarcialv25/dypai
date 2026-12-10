import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import {
  acquireDocumentLock,
  acquirePdfAdmission,
  buildRenderMultipart,
  canonicalJson,
  cleanupOrphanedPdfObjects,
  computeDocKey,
  computeFingerprint,
  InMemoryAdmissionStore,
  InMemoryDocumentLockStore,
  InMemoryDocumentRegistry,
  isAttemptObjectPath,
  keepLease,
  isOrgAllowed,
  loadPdfRendererConfig,
  mapRendererError,
  PDF_DOCUMENTS_DDL,
  PdfOperation,
  PdfRenderError,
  PdfRendererClient,
  PostgresDocumentRegistry,
  RedisAdmissionStore,
  RedisDocumentLockStore,
  sha256Hex,
  type PdfRenderCall,
} from "../pdf-renderer";

const OPTIONS = {
  paper: "A4" as const,
  landscape: false,
  margin_mm: { top: 15, right: 15, bottom: 15, left: 15 },
  locale: "es-ES",
  currency: "EUR",
  timezone: "Europe/Madrid",
};

const CALL: PdfRenderCall = {
  template: "<p>{{a}}</p>",
  header: null,
  footer: "<span class=\"pageNumber\"></span>",
  data: { a: 1 },
  options: OPTIONS,
  assets: [{ name: "logo.png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
};

const PDF = new TextEncoder().encode("%PDF-1.7\nfake pdf body\n%%EOF");

function pdfResponse(bytes: Uint8Array = PDF, pages = "2", extra: Record<string, string> = {}) {
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": "application/pdf",
      "x-pdf-pages": pages,
      "x-pdf-sha256": sha256Hex(bytes),
      "x-renderer-version": "pdf-renderer/1.0.0+gotenberg/8.37.0",
      ...extra,
    },
  });
}

function errorResponse(status: number, code: string, extra: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ error: { code, message: `renderer says ${code}`, ...extra } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "OK";
  } catch (error: any) {
    return error?.code ?? error?.message ?? String(error);
  }
}

describe("pdf-renderer config", () => {
  it("is off by default and parses the org allowlist", () => {
    const off = loadPdfRendererConfig({});
    expect(off.enabled).toBe(false);
    expect(off.allowedOrgs.size).toBe(0);
    expect(off.orgConcurrency).toBe(2);
    expect(off.globalConcurrency).toBe(8);

    const on = loadPdfRendererConfig({
      PDF_RENDERER_VERSION: " pdf-renderer/1.0.0+gotenberg/8.37.0 ",
      PDF_RENDER_ENABLED: "true",
      PDF_RENDER_ALLOWED_ORGS: " org-a, ,org-b ",
      PDF_RENDERER_URL: "http://renderer:8080/",
      PDF_RENDERER_TOKEN: "t",
      PDF_RENDER_GLOBAL_CONCURRENCY: "12",
    });
    expect(on.enabled).toBe(true);
    expect([...on.allowedOrgs]).toEqual(["org-a", "org-b"]);
    expect(on.url).toBe("http://renderer:8080");
    expect(on.globalConcurrency).toBe(12);
    expect(on.rendererVersion).toBe("pdf-renderer/1.0.0+gotenberg/8.37.0");
  });

  it("allows only listed orgs, every org with `*`, and never an empty org id", () => {
    const listed = loadPdfRendererConfig({ PDF_RENDER_ALLOWED_ORGS: "org-a" });
    expect(isOrgAllowed(listed, "org-a")).toBe(true);
    expect(isOrgAllowed(listed, "org-b")).toBe(false);
    expect(isOrgAllowed(loadPdfRendererConfig({}), "org-a")).toBe(false);

    const all = loadPdfRendererConfig({ PDF_RENDER_ALLOWED_ORGS: " * " });
    expect(isOrgAllowed(all, "org-a")).toBe(true);
    expect(isOrgAllowed(all, "any-other-org")).toBe(true);
    expect(isOrgAllowed(all, "")).toBe(false);
  });
});

describe("pdf-renderer client", () => {
  let fetchSpy: ReturnType<typeof spyOn> | undefined;
  afterEach(() => fetchSpy?.mockRestore());

  it("sends the contract multipart: request JSON part without filename + one part per asset", async () => {
    const { body, contentType } = buildRenderMultipart(CALL, 12_000, "BOUNDARY");
    const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
    const request = form.get("request");
    expect(typeof request).toBe("string");
    const parsed = JSON.parse(String(request));
    expect(parsed).toEqual({
      template: CALL.template,
      header: null,
      footer: CALL.footer,
      data: { a: 1 },
      options: OPTIONS,
      budget_ms: 12_000,
    });
    const assets = form.getAll("asset") as File[];
    expect(assets).toHaveLength(1);
    expect(assets[0].name).toBe("logo.png");
    expect(new Uint8Array(await assets[0].arrayBuffer())).toEqual(Uint8Array.from(CALL.assets[0].bytes));
  });

  it("only whitelisted options reach the renderer", () => {
    const smuggled = { ...OPTIONS, javascript: true, margin_mm: { ...OPTIONS.margin_mm, extra: 1 } } as any;
    const { body } = buildRenderMultipart({ ...CALL, options: smuggled }, 5_000, "B");
    const text = new TextDecoder().decode(body);
    expect(text).not.toContain("javascript");
    expect(text).not.toContain("extra");
  });

  it("returns pdf, pages, sha256 and renderer version; bearer token and budget are sent", async () => {
    let seen: { url: string; auth?: string; budget?: number } = { url: "" };
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: any, init: any) => {
      const form = await new Response(init.body, { headers: init.headers }).formData();
      seen = { url: String(url), auth: init.headers.authorization, budget: JSON.parse(String(form.get("request"))).budget_ms };
      return pdfResponse();
    }) as any);
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "secret" });
    const op = new PdfOperation(undefined, 25_000);
    const result = await client.render(CALL, { op, reserveAfterMs: 3_000 });
    op.dispose();
    expect(seen.url).toBe("http://renderer.test/v1/render");
    expect(seen.auth).toBe("Bearer secret");
    expect(seen.budget).toBeLessThanOrEqual(18_000);
    expect(result.pages).toBe(2);
    expect(result.sha256).toBe(sha256Hex(PDF));
    expect(result.rendererVersion).toContain("gotenberg");
  });

  it("retries once on 503 and succeeds", async () => {
    let calls = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      calls += 1;
      return calls === 1 ? errorResponse(503, "busy") : pdfResponse();
    }) as any);
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "t", random: () => 0 });
    const op = new PdfOperation(undefined, 25_000);
    const result = await client.render(CALL, { op, reserveAfterMs: 3_000 });
    op.dispose();
    expect(calls).toBe(2);
    expect(result.pages).toBe(2);
  });

  it("retries once on connection refused, never twice", async () => {
    let calls = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      calls += 1;
      throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
    }) as any);
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "t", random: () => 0 });
    const op = new PdfOperation(undefined, 25_000);
    expect(await codeOf(client.render(CALL, { op, reserveAfterMs: 3_000 }))).toBe("PDF_UNAVAILABLE");
    op.dispose();
    expect(calls).toBe(2);
  });

  it("does not retry a 503 when the remaining budget is too small", async () => {
    let calls = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      calls += 1;
      return errorResponse(503, "busy");
    }) as any);
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "t", random: () => 0 });
    // budget = 3600 - 1500 = 2100 ≥ 2000 for the first call; after the 150 ms pause it would be < 2000.
    const op = new PdfOperation(undefined, 3_600);
    expect(await codeOf(client.render(CALL, { op, reserveAfterMs: 0 }))).toBe("PDF_BUSY");
    op.dispose();
    expect(calls).toBe(1);
  });

  it("does not call the renderer at all without a minimum budget", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => pdfResponse()) as any);
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "t" });
    const op = new PdfOperation(undefined, 4_000);
    expect(await codeOf(client.render(CALL, { op, reserveAfterMs: 3_000 }))).toBe("PDF_TIMEOUT");
    op.dispose();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("never retries author errors (4xx)", async () => {
    let calls = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      calls += 1;
      return errorResponse(422, "template_invalid", { rule: "triple_stash" });
    }) as any);
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "t" });
    const op = new PdfOperation(undefined, 25_000);
    let error: any;
    try {
      await client.render(CALL, { op, reserveAfterMs: 3_000 });
    } catch (caught) {
      error = caught;
    }
    op.dispose();
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(PdfRenderError);
    expect(error.code).toBe("PDF_TEMPLATE_INVALID");
    expect(error.details.rule).toBe("triple_stash");
  });

  it("aborts the in-flight call when the operation deadline passes", async () => {
    let aborted = false;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((_url: any, init: any) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => {
        aborted = true;
        reject(init.signal.reason);
      });
    })) as any);
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "t" });
    const op = new PdfOperation(undefined, 3_600);
    let error: unknown;
    try {
      await client.render(CALL, { op, reserveAfterMs: 0 });
    } catch (caught) {
      error = caught;
    }
    expect(aborted).toBe(true);
    expect((op.translate(error) as any).code).toBe("PDF_TIMEOUT");
    op.dispose();
  }, 10_000);

  it("rejects oversized, over-paged, non-PDF and corrupted responses", async () => {
    const client = new PdfRendererClient({ url: "http://renderer.test", token: "t" });
    const cases: Array<[Response, string]> = [
      [new Response(PDF, { headers: { "content-length": String(16 * 1024 * 1024), "x-pdf-pages": "1" } }), "PDF_OUTPUT_TOO_LARGE"],
      [pdfResponse(PDF, "101"), "PDF_OUTPUT_TOO_LARGE"],
      [pdfResponse(new TextEncoder().encode("<html>not a pdf</html>")), "PDF_UNAVAILABLE"],
      [pdfResponse(PDF, "2", { "x-pdf-sha256": "00".repeat(32) }), "PDF_UNAVAILABLE"],
      [pdfResponse(PDF, "zero"), "PDF_UNAVAILABLE"],
    ];
    for (const [response, expected] of cases) {
      fetchSpy?.mockRestore();
      fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => response) as any);
      const op = new PdfOperation(undefined, 25_000);
      expect(await codeOf(client.render(CALL, { op, reserveAfterMs: 3_000 }))).toBe(expected);
      op.dispose();
    }
  });

  it("maps every renderer error code of the contract", () => {
    const cases: Array<[number, any, string]> = [
      [400, { error: { code: "bad_request" } }, "PDF_INPUT_INVALID"],
      [401, { error: { code: "unauthorized" } }, "PDF_UNAVAILABLE"],
      [413, { error: { code: "too_large", message: "data exceeds limit" } }, "PDF_INPUT_TOO_LARGE"],
      [413, { error: { code: "too_large", message: "PDF exceeds 15 MB" } }, "PDF_OUTPUT_TOO_LARGE"],
      [422, { error: { code: "template_invalid", rule: "partial" } }, "PDF_TEMPLATE_INVALID"],
      [422, { error: { code: "reference_not_allowed" } }, "PDF_TEMPLATE_INVALID"],
      [422, { error: { code: "template_too_expensive" } }, "PDF_TEMPLATE_TOO_EXPENSIVE"],
      [422, { error: { code: "asset_invalid" } }, "PDF_ASSET_ERROR"],
      [422, { error: { code: "too_many_pages" } }, "PDF_OUTPUT_TOO_LARGE"],
      [503, { error: { code: "busy" } }, "PDF_BUSY"],
      [503, { error: { code: "gotenberg_unavailable" } }, "PDF_UNAVAILABLE"],
      [504, { error: { code: "timeout" } }, "PDF_TIMEOUT"],
      [500, null, "PDF_UNAVAILABLE"],
    ];
    for (const [status, payload, expected] of cases) {
      const mapped = mapRendererError(status, payload);
      expect(`${status}:${payload?.error?.code}:${mapped.error.code}`).toBe(`${status}:${payload?.error?.code}:${expected}`);
      expect(mapped.retryable).toBe(status === 503);
    }
    // 5xx text never reaches the author.
    expect(mapRendererError(500, { error: { message: "gotenberg at 10.0.0.1 crashed" } }).error.message).not.toContain("10.0.0.1");
  });
});

describe("pdf admission (HM-970)", () => {
  const settings = { orgConcurrency: 2, globalConcurrency: 3, admissionWaitMs: 300, leaseTtlMs: 1_000 };

  it("enforces the org limit and the global limit, then frees slots on release", async () => {
    const store = new InMemoryAdmissionStore();
    const op = new PdfOperation(undefined, 25_000);
    const a1 = await acquirePdfAdmission(store, { orgId: "a", op, settings, minRemainingMs: 0 });
    const a2 = await acquirePdfAdmission(store, { orgId: "a", op, settings, minRemainingMs: 0 });
    expect(await codeOf(acquirePdfAdmission(store, { orgId: "a", op, settings, minRemainingMs: 0 }))).toBe("PDF_BUSY");
    const b1 = await acquirePdfAdmission(store, { orgId: "b", op, settings, minRemainingMs: 0 });
    let busy: any;
    try {
      await acquirePdfAdmission(store, { orgId: "c", op, settings, minRemainingMs: 0 });
    } catch (error) {
      busy = error;
    }
    expect(busy.code).toBe("PDF_BUSY");
    expect(busy.details.scope).toBe("global");

    await a1.release();
    await a1.release(); // idempotent
    const c1 = await acquirePdfAdmission(store, { orgId: "c", op, settings, minRemainingMs: 0 });
    await Promise.all([a2.release(), b1.release(), c1.release()]);
    expect(store.size).toBe(0);
    op.dispose();
  });

  it("waits (bounded) for a slot that frees up", async () => {
    const store = new InMemoryAdmissionStore();
    const op = new PdfOperation(undefined, 25_000);
    const one = { ...settings, orgConcurrency: 1, admissionWaitMs: 2_000 };
    const first = await acquirePdfAdmission(store, { orgId: "a", op, settings: one, minRemainingMs: 0 });
    setTimeout(() => void first.release(), 150);
    const second = await acquirePdfAdmission(store, { orgId: "a", op, settings: one, minRemainingMs: 0 });
    await second.release();
    op.dispose();
  });

  it("aborts the holder when the lease is lost", async () => {
    const store = new InMemoryAdmissionStore();
    const op = new PdfOperation(undefined, 25_000);
    const reservation = await acquirePdfAdmission(store, {
      orgId: "a", op, settings: { ...settings, renewEveryMs: 20 }, minRemainingMs: 0,
    });
    op.link(reservation.signal, "lease_lost");
    store.expire(reservation.reservationId);
    await Bun.sleep(80);
    expect(op.signal.aborted).toBe(true);
    expect((op.translate(new Error("x")) as any).code).toBe("PDF_UNAVAILABLE");
    await reservation.release();
    op.dispose();
  });

  it("stops renewing as soon as the operation aborts", async () => {
    let renewals = 0;
    const stop = new AbortController();
    const lease = keepLease({
      label: "t", ttlMs: 1_000, renewEveryMs: 20, stopOn: stop.signal,
      renew: async () => { renewals += 1; return true; },
      release: async () => {},
    });
    await Bun.sleep(70);
    stop.abort();
    const atStop = renewals;
    await Bun.sleep(80);
    expect(atStop).toBeGreaterThan(0);
    expect(renewals).toBe(atStop);
    await lease.release();
  });

  it("op.race gives up on a wait that ignores signals", async () => {
    const op = new PdfOperation(undefined, 30);
    const started = Date.now();
    let error: any;
    try {
      await op.race(Bun.sleep(300));
    } catch (caught) {
      error = caught;
    }
    expect(error.code).toBe("PDF_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(200);
    op.dispose();
  });

  it("keeps the lease through transient renewal errors shorter than the TTL", async () => {
    let failures = 0;
    const lease = keepLease({
      label: "t",
      ttlMs: 1_000,
      renewEveryMs: 20,
      renew: async () => {
        failures += 1;
        if (failures < 3) throw new Error("blip");
        return true;
      },
      release: async () => {},
    });
    await Bun.sleep(120);
    expect(lease.signal.aborted).toBe(false);
    await lease.release();
  });

  it("fails closed (PDF_UNAVAILABLE) when Redis is missing, not ready or erroring", async () => {
    const op = new PdfOperation(undefined, 25_000);
    const providers = [
      () => null,
      () => ({ status: "reconnecting", eval: async () => 1 }),
      () => ({ status: "ready", eval: async () => { throw new Error("READONLY"); } }),
      () => ({ status: "ready", eval: () => new Promise(() => {}) }),
    ];
    for (const provider of providers) {
      const store = new RedisAdmissionStore(provider as any);
      expect(await codeOf(acquirePdfAdmission(store, { orgId: "a", op, settings, minRemainingMs: 0 }))).toBe("PDF_UNAVAILABLE");
      const locks = new RedisDocumentLockStore(provider as any);
      expect(await codeOf(acquireDocumentLock(locks, { key: "k", token: "t", op, waitMs: 100, ttlMs: 1_000, minRemainingMs: 0 }))).toBe("PDF_UNAVAILABLE");
    }
    op.dispose();
  }, 15_000);
});

describe("pdf document lock (HM-971)", () => {
  it("serializes creators of the same key and only the owner can unlock", async () => {
    const store = new InMemoryDocumentLockStore();
    const op = new PdfOperation(undefined, 25_000);
    const first = await acquireDocumentLock(store, { key: "k", token: "a", op, waitMs: 2_000, ttlMs: 1_000, minRemainingMs: 0 });
    expect(await codeOf(acquireDocumentLock(store, { key: "k", token: "b", op, waitMs: 150, ttlMs: 1_000, minRemainingMs: 0 }))).toBe("PDF_BUSY");
    await store.unlock("k", "b"); // not the owner: no effect
    expect(store.isLocked("k")).toBe(true);
    setTimeout(() => void first.release(), 100);
    const second = await acquireDocumentLock(store, { key: "k", token: "b", op, waitMs: 2_000, ttlMs: 1_000, minRemainingMs: 0 });
    await second.release();
    expect(store.isLocked("k")).toBe(false);
    op.dispose();
  });
});

describe("pdf document identity (HM-971)", () => {
  it("doc_key follows the contract formula", () => {
    const key = computeDocKey({ projectId: "p", executionId: "e", stepId: "s" });
    expect(key).toBe(sha256Hex("pdf:v1|p|e|s"));
    expect(computeDocKey({ projectId: "p", documentKey: "F-1", executionId: "e", stepId: "s" })).toBe(sha256Hex("pdf:v1|p|F-1|s"));
    expect(computeDocKey({ projectId: "p", executionId: "e2", stepId: "s" })).not.toBe(key);
  });

  it("canonical JSON ignores key order", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"x":2,"y":1}]},"b":1}');
  });

  it("fingerprint changes when an asset's bytes change, not when key order does", () => {
    const base = {
      template: "t", header: null, footer: null, options: OPTIONS, rendererVersion: "pdf-renderer/1.0.0",
      assets: [{ name: "b.png", sha256: sha256Hex("B") }, { name: "a.png", sha256: sha256Hex("A") }],
    };
    const one = computeFingerprint({ ...base, data: { x: 1, y: 2 } });
    const reordered = computeFingerprint({ ...base, data: { y: 2, x: 1 }, assets: [...base.assets].reverse() });
    const changedAsset = computeFingerprint({ ...base, data: { x: 1, y: 2 }, assets: [{ name: "b.png", sha256: sha256Hex("B2") }, base.assets[1]] });
    expect(reordered).toBe(one);
    expect(changedAsset).not.toBe(one);
    expect(computeFingerprint({ ...base, data: { x: 1, y: 2 }, rendererVersion: "pdf-renderer/1.0.1" })).not.toBe(one);
    expect(() => computeFingerprint({ ...base, data: {}, rendererVersion: "" })).toThrow();
  });

  it("the registry keeps the first winner", async () => {
    const registry = new InMemoryDocumentRegistry();
    const row = { projectId: "p", docKey: "k", fingerprint: "f1", bucket: "b", path: "p1", sha256: "s", sizeBytes: 1, pages: 1 };
    expect((await registry.insertIfAbsent(row)).inserted).toBe(true);
    const second = await registry.insertIfAbsent({ ...row, fingerprint: "f2", path: "p2" });
    expect(second.inserted).toBe(false);
    expect(second.winner.path).toBe("p1");
    expect(second.winner.fingerprint).toBe("f1");
  });

  it("the shipped migration is the DDL the engine applies", () => {
    const migration = readFileSync(new URL("../../../sql/project-migrations/20261011-pdf-documents.sql", import.meta.url), "utf8");
    const normalize = (sql: string) => sql.split("\n").filter((line) => !line.startsWith("--")).join("\n").replace(/\s+/g, " ").trim();
    expect(normalize(migration)).toBe(normalize(PDF_DOCUMENTS_DDL));
  });

  it("orphan cleanup only deletes old, unpublished attempt objects", async () => {
    const registry = new InMemoryDocumentRegistry();
    const k = "a".repeat(32);
    const winner = `pdf/${k}/11111111-1111-4111-8111-111111111111/f.pdf`;
    const orphan = `pdf/${k}/22222222-2222-4222-8222-222222222222/f.pdf`;
    const fresh = `pdf/${k}/33333333-3333-4333-8333-333333333333/f.pdf`;
    await registry.insertIfAbsent({ projectId: "p", docKey: "k", fingerprint: "f", bucket: "b", path: winner, sha256: "s", sizeBytes: 1, pages: 1 });
    const old = new Date(Date.now() - 2 * 3600_000).toISOString();
    const objects = [
      { name: winner, created_at: old },
      { name: orphan, created_at: old },
      { name: fresh, created_at: new Date().toISOString() },
      { name: "pdf/user-upload.pdf", created_at: old },
    ];
    const deleted: string[] = [];
    const result = await cleanupOrphanedPdfObjects({
      projectId: "p",
      bucket: "b",
      registry,
      listObjects: async (_prefix, limit, offset) => objects.filter((o) => !deleted.includes(o.name)).slice(offset, offset + limit),
      deleteObject: async (name) => { deleted.push(name); },
    });
    expect(result.deleted).toEqual([orphan]);
    expect(isAttemptObjectPath(orphan)).toBe(true);
    expect(isAttemptObjectPath("pdf/user-upload.pdf")).toBe(false);
  });
});


describe("pdf_documents table is a platform migration (HM-892)", () => {
  /** Minimal postgres.js stand-in that records statements. */
  function fakeSql(state: { exists: boolean; ddlError?: any }) {
    const statements: string[] = [];
    const ddl: string[] = [];
    const sql: any = (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      statements.push(text);
      if (text.includes("to_regclass")) return Promise.resolve([{ relation: state.exists ? "system.pdf_documents" : null }]);
      return Promise.resolve([]);
    };
    sql.unsafe = async (text: string) => {
      ddl.push(text);
      if (state.ddlError) throw state.ddlError;
      state.exists = true;
      return [];
    };
    return { sql, statements, ddl };
  }

  it("table present ⇒ zero DDL, and the 'exists' answer is cached per project", async () => {
    PostgresDocumentRegistry.resetEnsuredForTests();
    const fake = fakeSql({ exists: true });
    const registry = new PostgresDocumentRegistry(fake.sql);
    await registry.get("p-exists", "k");
    await registry.get("p-exists", "k2");
    expect(fake.ddl).toEqual([]);
    expect(fake.statements.filter((text) => text.includes("to_regclass"))).toHaveLength(1);
  });

  it("table missing and CREATE denied (42501) ⇒ PDF_UNAVAILABLE, nothing cached", async () => {
    PostgresDocumentRegistry.resetEnsuredForTests();
    const denied = Object.assign(new Error("permission denied for schema system"), { code: "42501" });
    const fake = fakeSql({ exists: false, ddlError: denied });
    const registry = new PostgresDocumentRegistry(fake.sql);
    let error: any;
    try {
      await registry.get("p-denied", "k");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PdfRenderError);
    expect(error.code).toBe("PDF_UNAVAILABLE");
    expect(error.details.reason).toBe("pdf_documents_missing");
    expect(error.message).not.toContain("permission");
    expect(fake.ddl).toEqual([PDF_DOCUMENTS_DDL]);
    // The migration lands later: the next call finds the table, no DDL.
    const fixed = fakeSql({ exists: true });
    await new PostgresDocumentRegistry(fixed.sql).get("p-denied", "k");
    expect(fixed.ddl).toEqual([]);
  });

  it("table missing and CREATE allowed ⇒ created once with the shipped DDL", async () => {
    PostgresDocumentRegistry.resetEnsuredForTests();
    const fake = fakeSql({ exists: false });
    const registry = new PostgresDocumentRegistry(fake.sql);
    await registry.get("p-legacy", "k");
    await registry.get("p-legacy", "k");
    expect(fake.ddl).toEqual([PDF_DOCUMENTS_DDL]);
  });

  it("a concurrent creator winning the race is not an error", async () => {
    PostgresDocumentRegistry.resetEnsuredForTests();
    const state: { exists: boolean; ddlError?: any } = { exists: false };
    const fake = fakeSql(state);
    fake.sql.unsafe = async (text: string) => {
      fake.ddl.push(text);
      state.exists = true; // the other creator committed first
      throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
    };
    await new PostgresDocumentRegistry(fake.sql).get("p-race", "k");
    expect(fake.ddl).toHaveLength(1);
  });
});
