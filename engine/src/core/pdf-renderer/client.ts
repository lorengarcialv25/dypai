/**
 * HM-968 — HTTP client for the `pdf-renderer` service (contract v1 §3).
 *
 * `POST /v1/render`, bearer token, multipart/form-data:
 *   - part `request` (application/json, no filename):
 *       { template, header, footer, data, options, budget_ms }
 *   - one part per asset: name="asset", filename="<local name>"
 *
 * Options are rebuilt here from a whitelist; nothing else from the node input
 * reaches the renderer. One retry, only on 503 or connection refused, after a
 * jittered pause and only if enough of the operation budget remains. The
 * response is size-capped while streaming and validated (PDF magic, pages,
 * sha256) before anything is uploaded.
 */

import { logger } from "../logger";
import { PdfRenderError, pdfErrors } from "./errors";
import { jitter, sleep, type PdfOperation } from "./operation";
import { sha256Hex } from "./documents";

export const PDF_MAX_BYTES = 15 * 1024 * 1024;
export const PDF_MAX_PAGES = 100;
/** Upper bound for what we hand the renderer (its own phases must fit in it). */
export const RENDER_MAX_BUDGET_MS = 18_000;
/** Below this there is no point in calling (or retrying) the renderer. */
export const RENDER_MIN_BUDGET_MS = 2_000;
/** Network transfer slack on top of `budget_ms` for the HTTP call itself. */
export const RENDER_TRANSFER_GRACE_MS = 1_500;

export interface PdfRendererOptions {
  paper: "A4" | "Letter";
  landscape: boolean;
  margin_mm: { top: number; right: number; bottom: number; left: number };
  locale: string;
  currency: string;
  timezone: string;
}

/** Whitelist: only these keys, in this shape, ever reach the renderer. */
export function buildRendererOptions(input: PdfRendererOptions): PdfRendererOptions {
  return {
    paper: input.paper,
    landscape: input.landscape,
    margin_mm: {
      top: input.margin_mm.top,
      right: input.margin_mm.right,
      bottom: input.margin_mm.bottom,
      left: input.margin_mm.left,
    },
    locale: input.locale,
    currency: input.currency,
    timezone: input.timezone,
  };
}

export interface PdfRenderCall {
  template: string;
  header: string | null;
  footer: string | null;
  data: Record<string, unknown>;
  options: PdfRendererOptions;
  assets: Array<{ name: string; bytes: Uint8Array }>;
}

export interface PdfRenderResult {
  pdf: Uint8Array;
  pages: number;
  sha256: string;
  rendererVersion: string;
}

export interface PdfRendererClientOptions {
  url: string;
  token: string;
  /** `PDF_RENDERER_VERSION`; a different `X-Renderer-Version` discards the PDF (retryable). */
  expectedVersion?: string;
  /** Defaults to the global fetch, resolved at call time. */
  fetchImpl?: typeof fetch;
  random?: () => number;
}

class AttemptFailure extends Error {
  constructor(readonly error: PdfRenderError, readonly retryable: boolean) {
    super(error.message);
  }
}

const encoder = new TextEncoder();

function quoteHeaderValue(value: string): string {
  return value.replace(/[\r\n"\\]/g, "_");
}

export function buildRenderMultipart(
  call: PdfRenderCall,
  budgetMs: number,
  boundary: string = `----dypai-pdf-${crypto.randomUUID()}`,
): { body: Uint8Array; contentType: string } {
  const request = JSON.stringify({
    template: call.template,
    header: call.header,
    footer: call.footer,
    data: call.data,
    options: buildRendererOptions(call.options),
    budget_ms: budgetMs,
  });
  const chunks: Uint8Array[] = [];
  chunks.push(encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n`,
  ));
  chunks.push(encoder.encode(request));
  chunks.push(encoder.encode("\r\n"));
  for (const asset of call.assets) {
    chunks.push(encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="asset"; filename="${quoteHeaderValue(asset.name)}"\r\n` +
      "Content-Type: application/octet-stream\r\n\r\n",
    ));
    chunks.push(asset.bytes);
    chunks.push(encoder.encode("\r\n"));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));

  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function isConnectionRefused(error: any): boolean {
  const code = String(error?.code ?? error?.cause?.code ?? "");
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return true;
  return /ECONNREFUSED|connection refused|Unable to connect/i.test(String(error?.message ?? ""));
}

/** Renderer messages for author-facing 4xx are shown, trimmed; never 5xx text. */
function authorText(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return fallback;
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

export function mapRendererError(status: number, payload: any): { error: PdfRenderError; retryable: boolean } {
  const body = payload?.error ?? {};
  const code = String(body.code ?? "");
  const rule = typeof body.rule === "string" ? body.rule : undefined;
  const line = Number.isInteger(body.line) ? body.line : undefined;
  const message = body.message;

  if (status === 503) {
    return code === "busy"
      ? { error: pdfErrors.busy("renderer"), retryable: true }
      : { error: pdfErrors.unavailable("renderer"), retryable: true };
  }
  if (status === 504 || code === "timeout") return { error: pdfErrors.timeout(), retryable: false };
  if (status === 413 || code === "too_large") {
    // The renderer uses one code for oversized input and oversized output.
    const output = rule === "pdf_size" || /\bpdf\b/i.test(String(message ?? ""));
    return {
      error: output
        ? new PdfRenderError("PDF_OUTPUT_TOO_LARGE", authorText(message, "The generated PDF is larger than 15 MB."))
        : new PdfRenderError("PDF_INPUT_TOO_LARGE", authorText(message, "The template, data or assets are too large to render."), rule ? { limit: rule } : undefined),
      retryable: false,
    };
  }
  if (status === 422) {
    switch (code) {
      case "template_invalid":
        return { error: new PdfRenderError("PDF_TEMPLATE_INVALID", authorText(message, "The template uses a construct that is not allowed."), { rule, line }), retryable: false };
      case "reference_not_allowed":
        return { error: new PdfRenderError("PDF_TEMPLATE_INVALID", authorText(message, "The template references a resource that is not an asset of this call."), { rule: rule ?? "reference_not_allowed", line }), retryable: false };
      case "template_too_expensive":
        return { error: new PdfRenderError("PDF_TEMPLATE_TOO_EXPENSIVE", authorText(message, "The template would expand too much with this data (limit 50 000 iterations or 5 MB)."), rule ? { rule } : undefined), retryable: false };
      case "asset_invalid":
        return { error: new PdfRenderError("PDF_ASSET_ERROR", authorText(message, "An asset is not a valid PNG, JPEG, SVG or WebP image.")), retryable: false };
      case "too_many_pages":
        return { error: new PdfRenderError("PDF_OUTPUT_TOO_LARGE", authorText(message, "The generated PDF has more than 100 pages.")), retryable: false };
      default:
        break;
    }
  }
  if (status === 400) {
    return { error: new PdfRenderError("PDF_INPUT_INVALID", authorText(message, "The PDF request is malformed.")), retryable: false };
  }
  // 401 (token mismatch), unknown 4xx/5xx: an operator problem, not the author's.
  logger.error(`[pdf] renderer returned HTTP ${status} code=${code || "?"}`);
  return { error: pdfErrors.unavailable(`renderer_http_${status}`), retryable: false };
}

async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

export class PdfRendererClient {
  constructor(private readonly options: PdfRendererClientOptions) {}

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? globalThis.fetch;
  }

  /** Budget for the renderer: what is left, minus what we need afterwards. */
  static budgetFor(remainingMs: number, reserveAfterMs: number): number {
    return Math.min(RENDER_MAX_BUDGET_MS, remainingMs - reserveAfterMs - RENDER_TRANSFER_GRACE_MS);
  }

  async render(call: PdfRenderCall, args: { op: PdfOperation; reserveAfterMs: number }): Promise<PdfRenderResult> {
    const { op } = args;
    for (let attempt = 0; ; attempt += 1) {
      op.throwIfAborted();
      const budget = PdfRendererClient.budgetFor(op.remainingMs(), args.reserveAfterMs);
      if (budget < RENDER_MIN_BUDGET_MS) throw pdfErrors.timeout();
      try {
        return await this.once(call, budget, op);
      } catch (failure) {
        if (!(failure instanceof AttemptFailure)) throw failure;
        if (attempt > 0 || !failure.retryable) throw failure.error;
        const pause = jitter(150, 450, this.options.random);
        const after = PdfRendererClient.budgetFor(op.remainingMs() - pause, args.reserveAfterMs);
        if (after < RENDER_MIN_BUDGET_MS) throw failure.error;
        logger.warn(`[pdf] renderer attempt failed (${failure.error.code}); retrying once`);
        await sleep(pause, op.signal);
      }
    }
  }

  private async once(call: PdfRenderCall, budgetMs: number, op: PdfOperation): Promise<PdfRenderResult> {
    const { body, contentType } = buildRenderMultipart(call, budgetMs);
    const attemptTimeout = AbortSignal.timeout(budgetMs + RENDER_TRANSFER_GRACE_MS);
    const signal = AbortSignal.any([op.signal, attemptTimeout]);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.options.url}/v1/render`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.token}`,
          "content-type": contentType,
          accept: "application/pdf, application/json",
        },
        body,
        signal,
      });
    } catch (error: any) {
      if (op.signal.aborted) throw error;
      if (attemptTimeout.aborted) throw new AttemptFailure(pdfErrors.timeout(), false);
      const refused = isConnectionRefused(error);
      logger.warn(`[pdf] renderer unreachable: ${error?.code ?? ""} ${error?.message ?? error}`);
      throw new AttemptFailure(pdfErrors.unavailable("renderer"), refused);
    }

    try {
      if (response.status !== 200) {
        const raw = await readCapped(response, 64 * 1024);
        let payload: any = null;
        try {
          payload = raw ? JSON.parse(new TextDecoder().decode(raw)) : null;
        } catch {
          payload = null;
        }
        const mapped = mapRendererError(response.status, payload);
        throw new AttemptFailure(mapped.error, mapped.retryable);
      }

      const pdf = await readCapped(response, PDF_MAX_BYTES);
      if (!pdf) throw new AttemptFailure(new PdfRenderError("PDF_OUTPUT_TOO_LARGE", "The generated PDF is larger than 15 MB."), false);
      if (pdf.byteLength < PDF_MAGIC.length || PDF_MAGIC.some((byte, i) => pdf[i] !== byte)) {
        logger.error("[pdf] renderer returned a body that is not a PDF");
        throw new AttemptFailure(pdfErrors.unavailable("renderer_invalid_pdf"), false);
      }
      const pages = Number(response.headers.get("x-pdf-pages"));
      if (!Number.isInteger(pages) || pages < 1) {
        logger.error("[pdf] renderer response without a valid X-Pdf-Pages");
        throw new AttemptFailure(pdfErrors.unavailable("renderer_invalid_pages"), false);
      }
      if (pages > PDF_MAX_PAGES) {
        throw new AttemptFailure(new PdfRenderError("PDF_OUTPUT_TOO_LARGE", `The generated PDF has ${pages} pages (limit ${PDF_MAX_PAGES}).`), false);
      }
      const sha256 = sha256Hex(pdf);
      const declaredSha = response.headers.get("x-pdf-sha256");
      if (declaredSha && declaredSha.trim().toLowerCase() !== sha256) {
        logger.error("[pdf] renderer X-Pdf-Sha256 does not match the received bytes");
        throw new AttemptFailure(pdfErrors.unavailable("renderer_checksum"), false);
      }
      const rendererVersion = String(response.headers.get("x-renderer-version") ?? "").slice(0, 200) || "unknown";
      if (this.options.expectedVersion && rendererVersion !== this.options.expectedVersion) {
        // Never publish bytes from one version under a fingerprint of another: they
        // would be reused later as if produced by the configured version. During a
        // renderer rollout another pod may already serve it, hence retryable.
        logger.error(`[pdf] renderer version mismatch, PDF discarded: configured=${this.options.expectedVersion} served=${rendererVersion}`);
        throw new AttemptFailure(pdfErrors.unavailable("renderer_version_mismatch"), true);
      }
      return { pdf, pages, sha256, rendererVersion };
    } catch (error) {
      if (error instanceof AttemptFailure) throw error;
      if (op.signal.aborted) throw error;
      if (attemptTimeout.aborted) throw new AttemptFailure(pdfErrors.timeout(), false);
      throw new AttemptFailure(pdfErrors.unavailable("renderer_read"), false);
    }
  }
}
