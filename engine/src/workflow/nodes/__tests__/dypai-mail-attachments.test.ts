import { describe, it, expect, spyOn, beforeEach, afterEach } from "bun:test";
import { DypaiMailNode, dypaiMailTiming } from "../dypai-mail";
import { MAX_MESSAGE_BYTES } from "../dypai-mail/attachments";
import * as billingModule from "../dypai-mail/billing";
import { ResendNode } from "../resend";
import { resendApi } from "../_shared/resend-connector";
import { mockContext } from "./helpers";
import * as configModule from "../../../core/config";
import {
  emailQuotaManager,
  EMAIL_SEND_MARK_SENT_LUA,
  EMAIL_SEND_RELEASE_LUA,
  EMAIL_SEND_RESERVE_LUA,
  EMAIL_SEND_UNLOCK_LUA,
} from "../../../core/emailQuota";
import { redisClient } from "../../../core/redis";
import { StorageClient } from "../../../core/storage";
import { currentProjectId } from "../../../core/current-project";
import { requestConfigStorage, requestProjectIdStorage } from "../../../core/db";
import { WorkflowContext } from "../../context";
import { getAllResolvedNodes } from "../registry";
import { generateCapabilityCatalog } from "../capabilityCatalog";
import { parametersToJsonSchema } from "../jsonSchema";
import { NODE_DOCS } from "../node-docs";
import { stepExecutor } from "../../stepExecutor";

// ─── Fakes ──────────────────────────────────────────────────────────

const PROJECT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_B = "22222222-2222-2222-2222-222222222222";
const ORG = "33333333-3333-3333-3333-333333333333";
const PDF_BYTES = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n");

/** Physical objects keyed by `${project}/${bucket}/${path}`. */
let objects: Map<string, Uint8Array>;
let redisStore: Map<string, string>;
/** Per-command gate: the fake Redis awaits it before answering (pending = Redis not responding). */
let redisGates: Partial<Record<"set" | "reserve" | "release" | "markSent" | "unlock" | "other", Promise<unknown>>>;
const SCRIPT_KIND = new Map<string, "reserve" | "release" | "markSent" | "unlock">([
  [EMAIL_SEND_RESERVE_LUA, "reserve"],
  [EMAIL_SEND_RELEASE_LUA, "release"],
  [EMAIL_SEND_MARK_SENT_LUA, "markSent"],
  [EMAIL_SEND_UNLOCK_LUA, "unlock"],
]);
const never = () => new Promise<void>(() => {});
const after = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let resendCalls: Array<{ headers: Record<string, string>; body: any }>;
let resendResponder: (call: number, init: any) => Response | Promise<Response>;
let streamOverride: ((key: string) => Response | undefined) | undefined;

const spies: Array<{ mockRestore?: () => void }> = [];
let quotaSpy: ReturnType<typeof spyOn>;
let releaseSpy: ReturnType<typeof spyOn>;
let ledgerSpy: ReturnType<typeof spyOn>;
let signSpy: ReturnType<typeof spyOn>;

function track<T extends { mockRestore?: () => void }>(spy: T): T {
  spies.push(spy);
  return spy;
}

function setSettings(overrides: Record<string, any> = {}) {
  const real = configModule.getSettings();
  track(spyOn(configModule, "getSettings").mockReturnValue({
    ...real,
    RESEND_API_KEY: "re_managed_key",
    DYPAI_MAIL_FROM_ADDRESS: "noreply@mail.dypai.ai",
    ...overrides,
  } as any));
}

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  objects = new Map();
  redisStore = new Map();
  resendCalls = [];
  streamOverride = undefined;
  resendResponder = (n) => jsonResponse({ id: `email_${n}` });

  setSettings();

  // In-memory model of the two Lua scripts (each call runs to completion
  // without yielding, like EVAL). The real scripts run against a real Redis
  // in dypai-mail-idempotency.integration.test.ts.
  track(spyOn(redisClient, "getClient").mockReturnValue({
    set: async (key: string, value: string, ...args: any[]) => {
      await redisGates.set;
      if (args.includes("NX") && redisStore.has(key)) return null;
      redisStore.set(key, value);
      return "OK";
    },
    eval: async (script: string, numKeys: number, ...rest: string[]) => {
      const keys = rest.slice(0, numKeys);
      const argv = rest.slice(numKeys);
      const [marker, counter] = keys;
      await redisGates[SCRIPT_KIND.get(script) ?? "other"];
      if (script === EMAIL_SEND_RESERVE_LUA) {
        if (redisStore.has(marker)) return [2, -1];
        const limit = Number(argv[0]);
        let current = -1;
        let counted = "";
        if (limit > 0) {
          current = Number(redisStore.get(counter) ?? 0);
          if (current >= limit) return [0, current];
          current += 1;
          redisStore.set(counter, String(current));
          counted = counter;
        }
        redisStore.set(marker, `reserved|${counted}`);
        return [1, current];
      }
      if (script === EMAIL_SEND_RELEASE_LUA) {
        if (redisStore.get(keys[2]) !== argv[0]) return -1;
        const value = redisStore.get(marker);
        if (value === undefined || !value.startsWith("reserved|")) return 0;
        redisStore.delete(marker);
        if (value === `reserved|${counter}`) {
          const c = Number(redisStore.get(counter) ?? 0);
          if (c > 0) redisStore.set(counter, String(c - 1));
        }
        return 1;
      }
      if (script === EMAIL_SEND_MARK_SENT_LUA) {
        const value = redisStore.get(marker);
        if (value === undefined || !value.startsWith("reserved|")) return 0;
        redisStore.set(marker, `sent|${value.slice(9)}|${argv[0]}`);
        return 1;
      }
      if (script === EMAIL_SEND_UNLOCK_LUA) {
        if (redisStore.get(keys[0]) !== argv[0]) return 0;
        redisStore.delete(keys[0]);
        return 1;
      }
      throw new Error("unexpected script");
    },
  } as any));

  quotaSpy = track(spyOn(emailQuotaManager, "reserveForSend"));
  releaseSpy = track(spyOn(emailQuotaManager, "releaseForSend"));
  dypaiMailTiming.sendLockWaitMs = 1_000;
  dypaiMailTiming.redisOpTimeoutMs = 100;
  redisGates = {};
  ledgerSpy = track(spyOn(billingModule, "recordManagedEmailSend").mockResolvedValue("recorded"));
  track(spyOn(requestConfigStorage, "getStore").mockReturnValue({
    organization_id: ORG,
    email_monthly_limit: 100,
    subscription_plan: "pro",
  } as any));

  // Storage is project-scoped by the request context, exactly like
  // storage-r2.ts: the bucket/object lookup happens in the CURRENT project.
  signSpy = track(spyOn(StorageClient.prototype, "signDownload").mockImplementation(async (bucket: string, name: string) => {
    const key = `${currentProjectId()}/${bucket}/${name}`;
    if (!objects.has(key)) {
      throw Object.assign(new Error(`Object '${name}' not found`), { statusCode: 404 });
    }
    return { signed_url: `https://files.test/${encodeURIComponent(key)}` };
  }));

  track(spyOn(globalThis, "fetch").mockImplementation((async (input: any, init: any = {}) => {
    const url = String(input);
    if (url.startsWith("https://files.test/")) {
      const key = decodeURIComponent(url.slice("https://files.test/".length));
      const override = streamOverride?.(key);
      if (override) return override;
      const bytes = objects.get(key);
      return bytes ? new Response(bytes) : new Response("missing", { status: 404 });
    }
    if (url === "https://api.resend.com/emails") {
      resendCalls.push({ headers: { ...(init.headers || {}) }, body: JSON.parse(init.body) });
      return resendResponder(resendCalls.length, init);
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as any));
});

afterEach(() => {
  while (spies.length) spies.pop()?.mockRestore?.();
});

function counterKey(): string {
  return `email_usage:${ORG}:${new Date().toISOString().slice(0, 7)}`;
}

/** Slots used this month by the org (the Redis counter). */
function usage(): number {
  return Number(redisStore.get(counterKey()) ?? 0);
}

function exhaustQuota(): void {
  redisStore.set(counterKey(), "100");
}

function emailInput(extra: Record<string, any> = {}) {
  return { to: "client@test.com", subject: "Factura", body_type: "html", html: "<p>Adjunta</p>", ...extra };
}

function ctxFor(input: Record<string, any>, opts: { executionId?: string; stepId?: string } = {}) {
  const ctx = mockContext(input);
  (ctx.context.currentUser as any).execution_id = opts.executionId ?? "exec-1";
  ctx.step = { id: opts.stepId ?? "send_invoice", node_type: "dypai_mail" };
  return ctx;
}

function runIn(projectId: string, ctx: ReturnType<typeof ctxFor>) {
  return requestProjectIdStorage.run(projectId, () => DypaiMailNode.run(ctx));
}

function putObject(projectId: string, bucket: string, path: string, bytes: Uint8Array = PDF_BYTES) {
  objects.set(`${projectId}/${bucket}/${path}`, bytes);
}

async function expectRejectsBeforeQuota(promise: Promise<any>, pattern: RegExp) {
  await expect(promise).rejects.toThrow(pattern);
  expect(quotaSpy).not.toHaveBeenCalled();
  expect(resendCalls).toHaveLength(0);
  expect(redisStore.size).toBe(0);
}

// ─── Storage attachments ────────────────────────────────────────────

describe("dypai_mail attachments from storage", () => {
  it("reads { storage: { bucket, path } } from the project's storage and sends it as base64", async () => {
    putObject(PROJECT_A, "facturas", "pdf/abc/1/factura-F-1.pdf");
    const ctx = ctxFor(emailInput({ attachments: [{ storage: { bucket: "facturas", path: "pdf/abc/1/factura-F-1.pdf" } }] }));

    const result = await runIn(PROJECT_A, ctx);

    expect(result.ok).toBe(true);
    expect(signSpy).toHaveBeenCalledWith("facturas", "pdf/abc/1/factura-F-1.pdf", 5, false);
    expect(resendCalls[0].body.attachments).toEqual([
      { filename: "factura-F-1.pdf", content: PDF_BYTES.toString("base64"), content_type: "application/pdf" },
    ]);
  });

  it("accepts the full pdf_render output as `storage`, using only bucket and path", async () => {
    putObject(PROJECT_A, "facturas", "pdf/k/attempt/factura.pdf");
    const pdfRenderOutput = {
      ok: true,
      bucket: "facturas",
      path: "pdf/k/attempt/factura.pdf",
      filename: "ignored-name.pdf",
      size_bytes: 999999999,
      pages: 2,
      sha256: "deadbeef",
      reused: false,
      signed_url: "https://evil.example/should-not-be-fetched",
      url: "https://evil.example/also-ignored",
      project_id: PROJECT_B, // never trusted: storage is scoped by context
    };
    const ctx = ctxFor(emailInput({ attachments: [{ storage: pdfRenderOutput, filename: "Factura F-1.pdf" }] }));

    await runIn(PROJECT_A, ctx);

    expect(signSpy).toHaveBeenCalledTimes(1);
    expect(signSpy.mock.calls[0].slice(0, 2)).toEqual(["facturas", "pdf/k/attempt/factura.pdf"]);
    const [att] = resendCalls[0].body.attachments;
    expect(att.filename).toBe("Factura F-1.pdf");
    expect(att.content).toBe(PDF_BYTES.toString("base64"));
    expect(att.content_type).toBe("application/pdf");
  });

  it("mixes inline and storage attachments, keeping order and inline items untouched", async () => {
    putObject(PROJECT_A, "img", "logo.png", new Uint8Array([137, 80, 78, 71]));
    const ctx = ctxFor(emailInput({
      attachments: [
        { filename: "a.txt", content: "aGVsbG8=" },
        { storage: { bucket: "img", path: "logo.png" } },
        { storage: { bucket: "img", path: "logo.png" }, filename: "data.bin.unknown" },
      ],
    }));
    await runIn(PROJECT_A, ctx);
    const atts = resendCalls[0].body.attachments;
    expect(atts[0]).toEqual({ filename: "a.txt", content: "aGVsbG8=" });
    expect(atts[1]).toMatchObject({ filename: "logo.png", content_type: "image/png" });
    expect(atts[2]).toMatchObject({ filename: "data.bin.unknown", content_type: "image/png" });
  });

  it("defaults the content type to application/octet-stream for unknown extensions", async () => {
    putObject(PROJECT_A, "docs", "exports/report.xyz");
    const ctx = ctxFor(emailInput({ attachments: [{ storage: { bucket: "docs", path: "exports/report.xyz" } }] }));
    await runIn(PROJECT_A, ctx);
    expect(resendCalls[0].body.attachments[0].content_type).toBe("application/octet-stream");
  });

  it("cannot read another project's file (lookup is scoped to the current project)", async () => {
    putObject(PROJECT_B, "facturas", "pdf/b/factura.pdf");
    const ctx = ctxFor(emailInput({ attachments: [{ storage: { bucket: "facturas", path: "pdf/b/factura.pdf" } }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Attachment #1: 'facturas\/pdf\/b\/factura\.pdf' could not be read: file not found/);
  });

  it("fails clearly (and before quota) when the file does not exist", async () => {
    const ctx = ctxFor(emailInput({ attachments: [{ storage: { bucket: "facturas", path: "missing.pdf" } }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Attachment #1: .*not found/);
  });

  it("fails closed in a pool engine without a project context", async () => {
    while (spies.length) spies.pop()?.mockRestore?.();
    // Re-arm only what this test needs, with a pool-mode engine.
    setSettings({ PROJECT_ID: "pool" });
    quotaSpy = track(spyOn(emailQuotaManager, "reserveForSend"));
    signSpy = track(spyOn(StorageClient.prototype, "signDownload").mockResolvedValue({ signed_url: "https://files.test/x" }));
    const ctx = ctxFor(emailInput({ attachments: [{ storage: { bucket: "facturas", path: "x.pdf" } }] }));
    await expect(DypaiMailNode.run(ctx)).rejects.toThrow(/not available in this context/);
    expect(signSpy).not.toHaveBeenCalled();
    expect(quotaSpy).not.toHaveBeenCalled();
  });
});

// ─── Through the real step executor ─────────────────────────────────

describe("dypai_mail attachments through the step executor", () => {
  const pdfOutput = {
    ok: true, bucket: "facturas", path: "pdf/k/a/factura.pdf", filename: "factura.pdf",
    size_bytes: PDF_BYTES.byteLength, pages: 1, sha256: "x", reused: false,
  };

  function newContext() {
    const context = new WorkflowContext({}, { id: "u1", role: "authenticated", execution_id: "exec-ref" });
    context.addStepResult("pdf", pdfOutput, "pdf");
    return context;
  }

  it("resolves { storage: \"${vars.pdf}\" } to the step's output OBJECT and attaches the file", async () => {
    putObject(PROJECT_A, "facturas", "pdf/k/a/factura.pdf");
    const context = newContext();
    const step = {
      id: "mail",
      node_type: "dypai_mail",
      parameters: { ...emailInput(), attachments: [{ storage: "${vars.pdf}" }] },
    };
    await requestProjectIdStorage.run(PROJECT_A, () => stepExecutor.executeStep(step, context));

    expect(context.nodesInputs.mail.attachments[0].storage).toEqual(pdfOutput); // object, not a string
    expect(signSpy.mock.calls[0].slice(0, 2)).toEqual(["facturas", "pdf/k/a/factura.pdf"]);
    expect(resendCalls[0].body.attachments[0]).toMatchObject({ filename: "factura.pdf", content_type: "application/pdf" });
  });

  it("resolves nested refs inside storage and a missing step fails clearly before quota", async () => {
    putObject(PROJECT_A, "facturas", "pdf/k/a/factura.pdf");
    const ok = newContext();
    await requestProjectIdStorage.run(PROJECT_A, () => stepExecutor.executeStep({
      id: "mail", node_type: "dypai_mail",
      parameters: { ...emailInput(), attachments: [{ storage: { bucket: "${vars.pdf.bucket}", path: "${vars.pdf.path}" } }] },
    }, ok));
    expect(resendCalls).toHaveLength(1);

    const missing = newContext();
    await expect(requestProjectIdStorage.run(PROJECT_A, () => stepExecutor.executeStep({
      id: "mail2", node_type: "dypai_mail",
      parameters: { ...emailInput(), attachments: [{ storage: "${vars.nope}" }] },
    }, missing))).rejects.toThrow(/Attachment #1: 'storage' must be an object/);
    expect(quotaSpy).toHaveBeenCalledTimes(1);
  });

  it("accepts a JSON-stringified storage reference safely", async () => {
    putObject(PROJECT_A, "facturas", "pdf/k/a/factura.pdf");
    const ctx = ctxFor(emailInput({ attachments: [{ storage: JSON.stringify(pdfOutput) }] }));
    await runIn(PROJECT_A, ctx);
    expect(resendCalls[0].body.attachments[0].filename).toBe("factura.pdf");
  });
});

// ─── Validation (always before quota) ───────────────────────────────

describe("dypai_mail attachment validation", () => {
  it("rejects a remote `path` attachment with an explicit message", async () => {
    const ctx = ctxFor(emailInput({ attachments: [{ filename: "x.pdf", path: "https://example.com/x.pdf" }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /remote 'path' \(URL\) attachments are not supported/);
  });

  it("rejects a storage path that is a URL or escapes the bucket", async () => {
    for (const bad of ["https://example.com/x.pdf", "//example.com/x.pdf", "../other/x.pdf", "/abs/x.pdf", "a/../../x.pdf"]) {
      const ctx = ctxFor(emailInput({ attachments: [{ storage: { bucket: "facturas", path: bad } }] }));
      await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Attachment #1: 'storage\.path'/);
    }
  });

  it("rejects unknown keys on both shapes", async () => {
    const inline = ctxFor(emailInput({ attachments: [{ filename: "a.pdf", content: "JVBERi0=", disposition: "inline" }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, inline), /unknown field\(s\) 'disposition'/);

    const storage = ctxFor(emailInput({ attachments: [{ storage: { bucket: "b", path: "a.pdf" }, content: "JVBERi0=" }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, storage), /unknown field\(s\) 'content'/);

    const projectOverride = ctxFor(emailInput({ attachments: [{ storage: { bucket: "b", path: "a.pdf" }, project_id: PROJECT_B }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, projectOverride), /unknown field\(s\) 'project_id'/);
  });

  it("rejects malformed inline items", async () => {
    const noName = ctxFor(emailInput({ attachments: [{ content: "JVBERi0=" }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, noName), /'filename' must be a non-empty string/);

    const notBase64 = ctxFor(emailInput({ attachments: [{ filename: "a.txt", content: "hola, ¿qué tal?" }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, notBase64), /not valid base64/);

    // A data URI that is not base64 is still rejected.
    const plainDataUri = ctxFor(emailInput({ attachments: [{ filename: "a.txt", content: "data:text/plain,hola mundo" }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, plainDataUri), /not valid base64/);

    const notArray = ctxFor(emailInput({ attachments: { filename: "a.pdf", content: "JVBERi0=" } }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, notArray), /must be an array/);
  });

  it("compat: unwraps a base64 data URI and takes its MIME type when content_type is missing", async () => {
    await runIn(PROJECT_A, ctxFor(emailInput({
      attachments: [
        { filename: "a.pdf", content: "data:application/pdf;base64,JVBERi0=" },
        { filename: "b.png", content: "data:image/png;name=b.png;base64,iVBORw0KGgo=", content_type: "image/x-custom" },
        { filename: "c.bin", content: "DATA:;base64,AAEC" },
      ],
    })));
    expect(resendCalls[0].body.attachments).toEqual([
      { filename: "a.pdf", content: "JVBERi0=", content_type: "application/pdf" },
      { filename: "b.png", content: "iVBORw0KGgo=", content_type: "image/x-custom" }, // explicit type wins
      { filename: "c.bin", content: "AAEC" },
    ]);
  });

  it("compat: accepts base64 wrapped with line breaks (Postgres encode(…, 'base64'))", async () => {
    const raw = Buffer.alloc(200, 7);
    const wrapped = raw.toString("base64").replace(/(.{76})/g, "$1\n");
    expect(wrapped).toContain("\n");
    await runIn(PROJECT_A, ctxFor(emailInput({ attachments: [{ filename: "r.bin", content: wrapped }] })));
    const [att] = resendCalls[0].body.attachments;
    expect(att).toEqual({ filename: "r.bin", content: wrapped });
    expect(Buffer.from(att.content, "base64").equals(raw)).toBe(true);
  });

  it("rejects more than 10 attachments", async () => {
    const attachments = Array.from({ length: 11 }, (_, i) => ({ filename: `f${i}.txt`, content: "aGk=" }));
    const ctx = ctxFor(emailInput({ attachments }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Too many attachments: 11 \(maximum 10/);
  });

  it("accepts exactly 10 attachments", async () => {
    const attachments = Array.from({ length: 10 }, (_, i) => ({ filename: `f${i}.txt`, content: "aGk=" }));
    await runIn(PROJECT_A, ctxFor(emailInput({ attachments })));
    expect(resendCalls[0].body.attachments).toHaveLength(10);
  });

  it("rejects inline base64 + body over 35 MB before quota", async () => {
    const big = "A".repeat(MAX_MESSAGE_BYTES - 10);
    const ctx = ctxFor(emailInput({ html: "<p>0123456789</p>", attachments: [{ filename: "big.bin", content: big }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Email too large/);
  });

  it("stops a storage download as soon as it exceeds the remaining budget", async () => {
    // Body almost fills the cap; the stored file is small but does not fit.
    const html = "x".repeat(MAX_MESSAGE_BYTES - 100);
    putObject(PROJECT_A, "facturas", "big.pdf", new Uint8Array(200));
    let pulled = 0;
    streamOverride = (key) => {
      if (!key.endsWith("big.pdf")) return undefined;
      // No content-length: the byte counter must stop the stream itself.
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          if (pulled > 1000) return controller.close();
          controller.enqueue(new Uint8Array(64));
        },
      });
      return new Response(stream);
    };
    const ctx = ctxFor(emailInput({ html, attachments: [{ storage: { bucket: "facturas", path: "big.pdf" } }] }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Attachment #1: 'facturas\/big\.pdf' could not be attached: the file is larger/);
    expect(pulled).toBeLessThan(10);
  });

  it("does not reserve quota when a later attachment fails after an earlier one loaded", async () => {
    putObject(PROJECT_A, "facturas", "ok.pdf");
    const ctx = ctxFor(emailInput({
      attachments: [
        { storage: { bucket: "facturas", path: "ok.pdf" } },
        { storage: { bucket: "facturas", path: "missing.pdf" } },
      ],
    }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Attachment #2/);
  });
});

// ─── Idempotency ────────────────────────────────────────────────────

describe("dypai_mail idempotency", () => {
  it("sends a stable 64-hex Idempotency-Key derived from project, execution and step", async () => {
    await runIn(PROJECT_A, ctxFor(emailInput(), { executionId: "exec-1", stepId: "send_invoice" }));
    await runIn(PROJECT_A, ctxFor(emailInput(), { executionId: "exec-1", stepId: "send_invoice" }));
    await runIn(PROJECT_A, ctxFor(emailInput(), { executionId: "exec-1", stepId: "send_copy" }));
    await runIn(PROJECT_A, ctxFor(emailInput(), { executionId: "exec-2", stepId: "send_invoice" }));
    await runIn(PROJECT_B, ctxFor(emailInput(), { executionId: "exec-1", stepId: "send_invoice" }));

    const keys = resendCalls.map((c) => c.headers["Idempotency-Key"]);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[0]).toBe(keys[1]); // same execution + step
    expect(keys[2]).not.toBe(keys[0]); // another email step
    expect(keys[3]).not.toBe(keys[0]); // another execution
    expect(keys[4]).not.toBe(keys[0]); // another project
  });

  it("idempotency_key is not exposed in v1 (catalog, node schema, docs)", async () => {
    const catalog = generateCapabilityCatalog(await getAllResolvedNodes());
    const send = catalog.groups.find((g) => g.id === "dypai.email")?.operations.find((o) => o.operation === "send");
    expect(send).toBeDefined();
    expect(send!.authoring_signature).not.toContain("idempotency_key");
    expect(Object.keys((send!.input_schema as any).properties)).not.toContain("idempotency_key");
    expect(JSON.stringify(send)).not.toContain("idempotency_key");
    expect(Object.keys(parametersToJsonSchema(DypaiMailNode.parameters).properties ?? {})).not.toContain("idempotency_key");
    expect(DypaiMailNode.parameters.find((p) => p.name === "idempotency_key")?.visibility).toBe("internal");
    expect(JSON.stringify(NODE_DOCS.dypai_mail)).not.toContain("idempotency_key");
  });

  it("without idempotency_key the identity is the execution id", async () => {
    await runIn(PROJECT_A, ctxFor(emailInput(), { executionId: "exec-1" }));
    const { computeSendKey } = await import("../dypai-mail/send-identity");
    expect(resendCalls[0].headers["Idempotency-Key"]).toBe(computeSendKey(PROJECT_A, "exec-1", "send_invoice"));
  });

  it("still honours the internal idempotency_key instead of the execution id when given", async () => {
    const input = emailInput({ idempotency_key: "factura-F-2026-0142" });
    await runIn(PROJECT_A, ctxFor(input, { executionId: "exec-1" }));
    await runIn(PROJECT_A, ctxFor(input, { executionId: "exec-2" }));
    await runIn(PROJECT_A, ctxFor(emailInput({ idempotency_key: "factura-F-2026-0143" }), { executionId: "exec-1" }));
    const keys = resendCalls.map((c) => c.headers["Idempotency-Key"]);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("rejects an idempotency_key longer than 200 characters before quota", async () => {
    const ctx = ctxFor(emailInput({ idempotency_key: "k".repeat(201) }));
    await expectRejectsBeforeQuota(runIn(PROJECT_A, ctx), /Idempotency key is too long/);
  });

  it("a retry with the same key reuses the reservation and sends the same key/payload to the ledger", async () => {
    putObject(PROJECT_A, "facturas", "f.pdf");
    const input = emailInput({ attachments: [{ storage: { bucket: "facturas", path: "f.pdf" } }] });
    // Resend replays the stored response for the same key + payload.
    resendResponder = () => jsonResponse({ id: "email_original" });

    const first = await runIn(PROJECT_A, ctxFor(input));
    const second = await runIn(PROJECT_A, ctxFor(input));

    expect(first.id).toBe("email_original");
    expect(second.id).toBe("email_original");
    expect(usage()).toBe(1); // one slot for both attempts
    expect((await quotaSpy.mock.results[1].value).reused).toBe(true);
    // The writer deduplicates by send key in Postgres (integration test).
    const key = resendCalls[0].headers["Idempotency-Key"];
    expect(ledgerSpy.mock.calls.map((c: any[]) => c[0].sendKey)).toEqual([key, key]);
    expect(resendCalls[0].body).toEqual(resendCalls[1].body); // identical payload on retry
  });

  it("allows the retry even if the quota ran out in between", async () => {
    await runIn(PROJECT_A, ctxFor(emailInput()));
    exhaustQuota();

    const retry = await runIn(PROJECT_A, ctxFor(emailInput()));
    expect(retry.ok).toBe(true);
    expect(usage()).toBe(100);

    // A different send (new execution) is still blocked by the exhausted quota.
    await expect(runIn(PROJECT_A, ctxFor(emailInput(), { executionId: "exec-new" }))).rejects.toThrow(/Monthly email limit reached/);
  });

  it("B2: concurrent attempts with the same key cannot send when the quota is exhausted", async () => {
    exhaustQuota();
    const results = await Promise.allSettled([
      runIn(PROJECT_A, ctxFor(emailInput())),
      runIn(PROJECT_A, ctxFor(emailInput())),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(resendCalls).toHaveLength(0);
    expect([...redisStore.keys()].some((k) => k.startsWith("email_send:"))).toBe(false);
  });

  it("B2: concurrent attempts with the same key reserve a single slot", async () => {
    const results = await Promise.all([
      runIn(PROJECT_A, ctxFor(emailInput())),
      runIn(PROJECT_A, ctxFor(emailInput())),
      runIn(PROJECT_A, ctxFor(emailInput())),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(usage()).toBe(1);
    expect(new Set(resendCalls.map((c) => c.headers["Idempotency-Key"])).size).toBe(1);
  });

  it("releases the reservation on a definitive rejection (4xx), so the retry reserves again", async () => {
    resendResponder = (n) => (n === 1 ? jsonResponse({ name: "validation_error", message: "bad" }, 422) : jsonResponse({ id: "email_ok" }));

    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(/DYPAI Mail error \(422\): bad/);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(usage()).toBe(0);
    expect(ledgerSpy).not.toHaveBeenCalled();

    const retry = await runIn(PROJECT_A, ctxFor(emailInput()));
    expect(retry.id).toBe("email_ok");
    expect(usage()).toBe(1);
    expect(ledgerSpy).toHaveBeenCalledTimes(1);
  });

  it("I1: keeps the reservation when the outcome is ambiguous (accepted, then the connection drops)", async () => {
    // Resend accepts the email, but no response ever reaches us (transport
    // retries included).
    let connectionDown = true;
    resendResponder = () => {
      if (connectionDown) throw new TypeError("socket hang up");
      return jsonResponse({ id: "email_accepted" }); // replay of the stored answer
    };

    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow();
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(usage()).toBe(1);
    expect(ledgerSpy).not.toHaveBeenCalled();

    // The quota runs out meanwhile; the retry still goes through with the same key.
    connectionDown = false;
    exhaustQuota();
    const retry = await runIn(PROJECT_A, ctxFor(emailInput()));
    expect(retry.id).toBe("email_accepted");
    expect(new Set(resendCalls.map((c) => c.headers["Idempotency-Key"])).size).toBe(1);
    expect(ledgerSpy).toHaveBeenCalledTimes(1);
  }, 10_000);

  it("I1: keeps the reservation when the workflow times out after the provider accepted", async () => {
    const controller = new AbortController();
    resendResponder = (_n, init) => new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      controller.abort(); // the workflow deadline fires while the request is in flight
    });
    const ctx = ctxFor(emailInput());
    (ctx as any).abortSignal = controller.signal;
    await expect(runIn(PROJECT_A, ctx)).rejects.toThrow();
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(usage()).toBe(1);
  });

  it("I1: keeps the reservation on a 5xx", async () => {
    resendResponder = () => jsonResponse({ message: "internal" }, 500);
    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(/DYPAI Mail error \(500\)/);
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(usage()).toBe(1);
  }, 10_000);

  it("does not release a reservation it did not make (failed retry of a sent email)", async () => {
    await runIn(PROJECT_A, ctxFor(emailInput()));
    resendResponder = () => jsonResponse({ name: "invalid_idempotent_request", message: "Same key, different payload" }, 409);

    await expect(runIn(PROJECT_A, ctxFor(emailInput({ subject: "Changed" })))).rejects.toThrow(
      /DYPAI Mail error \(409\): an email with this identity was already sent in the last 24 hours with different content/,
    );
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(usage()).toBe(1);
  });

  it("explains a concurrent 409 distinctly and keeps the reservation", async () => {
    resendResponder = () => jsonResponse({ name: "concurrent_idempotent_requests", message: "in progress" }, 409);
    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(/already being sent by another attempt/);
    expect(usage()).toBe(1);
  });

  function markerValue(): string | undefined {
    return [...redisStore.entries()].find(([k]) => k.endsWith(":quota"))?.[1];
  }

  it("N1: a 429 on one attempt cannot undo the slot of a concurrent same-key attempt that sent (429 first)", async () => {
    dypaiMailTiming.sendLockWaitMs = 5_000; // A spends ~1.5 s in transport retries
    const spans: Array<[number, number]> = [];
    resendResponder = async (n) => {
      const start = Date.now();
      await new Promise((r) => setTimeout(r, 40));
      spans.push([start, Date.now()]);
      // A's request and its two transport retries are rate-limited.
      return n <= 3 ? jsonResponse({ name: "rate_limit_exceeded", message: "slow down" }, 429) : jsonResponse({ id: "email_b" });
    };
    const a = runIn(PROJECT_A, ctxFor(emailInput()));
    await new Promise((r) => setTimeout(r, 5));
    const b = runIn(PROJECT_A, ctxFor(emailInput()));
    const [ra, rb] = await Promise.allSettled([a, b]);

    expect(ra.status).toBe("rejected");
    expect(rb.status).toBe("fulfilled");
    // Provider calls never overlap for one identity: B starts after A's last retry.
    expect(spans).toHaveLength(4);
    expect(spans[3][0]).toBeGreaterThanOrEqual(spans[2][1]);
    // A released its own slot before B started; B reserved again and sent.
    expect(usage()).toBe(1);
    expect(markerValue()).toMatch(/^sent\|.*\|email_b$/);
  }, 15_000);

  it("N1: a 429 after a concurrent same-key 200 keeps the slot (marker is `sent`)", async () => {
    resendResponder = async (n) => {
      await new Promise((r) => setTimeout(r, 30));
      return n === 1 ? jsonResponse({ id: "email_a" }) : jsonResponse({ name: "rate_limit_exceeded", message: "slow down" }, 429);
    };
    const a = runIn(PROJECT_A, ctxFor(emailInput()));
    await new Promise((r) => setTimeout(r, 5));
    const b = runIn(PROJECT_A, ctxFor(emailInput()));
    const [ra, rb] = await Promise.allSettled([a, b]);

    expect(ra.status).toBe("fulfilled");
    expect(rb.status).toBe("rejected");
    expect(usage()).toBe(1);
    expect(markerValue()).toMatch(/\|email_a$/);
  }, 15_000);

  it("N1: an attempt that cannot get the send lock fails retryably without calling the provider or the quota", async () => {
    dypaiMailTiming.sendLockWaitMs = 200;
    const ctx = ctxFor(emailInput());
    // Another attempt with the same identity holds the lock.
    const { computeSendKey } = await import("../dypai-mail/send-identity");
    const key = computeSendKey(PROJECT_A, "exec-1", "send_invoice");
    redisStore.set(`email_send:${key}:lock`, "someone-else");

    await expect(runIn(PROJECT_A, ctx)).rejects.toThrow(/already being sent by another attempt/);
    expect(resendCalls).toHaveLength(0);
    expect(quotaSpy).not.toHaveBeenCalled();
    expect(redisStore.get(`email_send:${key}:lock`)).toBe("someone-else");
  });

  it("releases the send lock after success and after failure", async () => {
    await runIn(PROJECT_A, ctxFor(emailInput()));
    resendResponder = () => jsonResponse({ message: "bad" }, 422);
    await expect(runIn(PROJECT_A, ctxFor(emailInput(), { executionId: "exec-2" }))).rejects.toThrow();
    expect([...redisStore.keys()].filter((k) => k.endsWith(":lock"))).toEqual([]);
  });

  // ── N7: every Redis step of the send path is bounded ──

  const lockKeys = () => [...redisStore.keys()].filter((k) => k.endsWith(":lock"));
  const NOT_CONFIRMED = /could not confirm this send right now, so nothing was sent/;

  it("N7: lock SET never answers ⇒ retryable error fast, no quota, no provider", async () => {
    redisGates.set = never();
    const started = Date.now();
    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(NOT_CONFIRMED);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(quotaSpy).not.toHaveBeenCalled();
    expect(resendCalls).toHaveLength(0);
  });

  it("N7: a lock granted after the budget is released by its token", async () => {
    redisGates.set = after(250);
    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(NOT_CONFIRMED);
    expect(resendCalls).toHaveLength(0);
    await after(400);
    expect(lockKeys()).toEqual([]);
  });

  it("N7: cancellation while the lock SET is pending stops waiting; a late OK is unlocked", async () => {
    dypaiMailTiming.redisOpTimeoutMs = 5_000;
    redisGates.set = after(250);
    const controller = new AbortController();
    const ctx = ctxFor(emailInput());
    (ctx as any).abortSignal = controller.signal;
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    await expect(runIn(PROJECT_A, ctx)).rejects.toThrow(NOT_CONFIRMED);
    expect(Date.now() - started).toBeLessThan(200);
    await after(400);
    expect(lockKeys()).toEqual([]);
    expect(resendCalls).toHaveLength(0);
  });

  it("N7: reservation never answers ⇒ retryable error, provider not called", async () => {
    redisGates.reserve = never();
    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(NOT_CONFIRMED);
    expect(resendCalls).toHaveLength(0);
    expect(usage()).toBe(0);
  });

  it("N7: a reservation granted late is undone under the lock, then the lock is released", async () => {
    redisGates.reserve = after(250);
    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(NOT_CONFIRMED);
    expect(resendCalls).toHaveLength(0);
    await after(500);
    expect(usage()).toBe(0);
    expect([...redisStore.keys()].filter((k) => k.startsWith("email_send:"))).toEqual([]);
  });

  it("N7: MARK_SENT never answering cannot block metering nor the result of an accepted email", async () => {
    redisGates.markSent = never();
    const started = Date.now();
    const result = await runIn(PROJECT_A, ctxFor(emailInput()));
    expect(result.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(ledgerSpy).toHaveBeenCalledTimes(1);
    expect(lockKeys()).toEqual([]); // unlock still ran
  });

  it("N7: UNLOCK never answering cannot block metering nor the result", async () => {
    redisGates.unlock = never();
    const result = await runIn(PROJECT_A, ctxFor(emailInput()));
    expect(result.ok).toBe(true);
    expect(ledgerSpy).toHaveBeenCalledTimes(1);
  });

  it("N7: a hanging compensation does not hold back the provider error", async () => {
    redisGates.release = never();
    resendResponder = () => jsonResponse({ name: "validation_error", message: "bad" }, 422);
    const started = Date.now();
    await expect(runIn(PROJECT_A, ctxFor(emailInput()))).rejects.toThrow(/\(422\)/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("fails open when Redis is unavailable (header still sent, writer still called with the key)", async () => {
    (redisClient.getClient as any).mockReturnValue(null);
    await runIn(PROJECT_A, ctxFor(emailInput()));
    expect((await quotaSpy.mock.results[0].value).tracked).toBe(false);
    expect(ledgerSpy).toHaveBeenCalledTimes(1);
    expect(resendCalls[0].headers["Idempotency-Key"]).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ─── Shared transport ───────────────────────────────────────────────

describe("resend transport compatibility", () => {
  it("the bring-your-own-key resend node sends no Idempotency-Key and keeps its error format", async () => {
    const ctx = mockContext(
      { operation: "send_email", from: "me@brand.com", to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" },
      { credentials: { apiKey: "re_user_key" } },
    );
    const result = await ResendNode.run(ctx);
    expect(result.id).toBe("email_1");
    expect(resendCalls[0].headers.Authorization).toBe("Bearer re_user_key");
    expect(resendCalls[0].headers["Idempotency-Key"]).toBeUndefined();

    resendResponder = () => jsonResponse({ name: "invalid_idempotent_request", message: "conflict" }, 409);
    await expect(ResendNode.run(ctx)).rejects.toThrow("Resend error (409): conflict");
  });

  it("resendApi honours the deadline", async () => {
    while (spies.length) spies.pop()?.mockRestore?.();
    track(spyOn(globalThis, "fetch").mockImplementation(((_url: any, init: any) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })) as any));
    const started = Date.now();
    await expect(resendApi("k", "POST", "/emails", {}, "DYPAI Mail error", { deadlineMs: 50 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("resendApi honours the caller's abort signal", async () => {
    while (spies.length) spies.pop()?.mockRestore?.();
    track(spyOn(globalThis, "fetch").mockImplementation(((_url: any, init: any) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })) as any));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(resendApi("k", "POST", "/emails", {}, "x", { abortSignal: controller.signal })).rejects.toThrow();
  });
});
