/**
 * Typed errors for `dypai.pdf.renderHtml` (contract v1 §2).
 *
 * Messages are written for the app author: they say what to change or that the
 * call can be retried, and never mention internal services, hosts or Redis.
 * Infrastructure detail goes to the engine log only.
 */

export type PdfErrorCode =
  | "PDF_DISABLED"
  | "PDF_BUSY"
  | "PDF_UNAVAILABLE"
  | "PDF_INPUT_INVALID"
  | "PDF_INPUT_TOO_LARGE"
  | "PDF_REQUIRED_MISSING"
  | "PDF_ASSET_ERROR"
  | "PDF_TEMPLATE_INVALID"
  | "PDF_TEMPLATE_TOO_EXPENSIVE"
  | "PDF_TIMEOUT"
  | "PDF_OUTPUT_TOO_LARGE"
  | "PDF_DOCUMENT_CONFLICT";

const RETRYABLE = new Set<PdfErrorCode>(["PDF_BUSY", "PDF_UNAVAILABLE", "PDF_TIMEOUT"]);

export class PdfRenderError extends Error {
  readonly code: PdfErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: PdfErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = "PdfRenderError";
    this.code = code;
    this.retryable = RETRYABLE.has(code);
    if (details && Object.keys(details).length > 0) this.details = details;
  }
}

export function isPdfRenderError(error: unknown): error is PdfRenderError {
  return error instanceof PdfRenderError;
}

export const pdfErrors = {
  disabled: () => new PdfRenderError(
    "PDF_DISABLED",
    "PDF generation is not enabled for this project.",
  ),
  busy: (scope: "organization" | "global" | "document" | "renderer") => new PdfRenderError(
    "PDF_BUSY",
    "Too many PDFs are being generated right now. Retry in a few seconds.",
    { scope },
  ),
  unavailable: (reason?: string) => new PdfRenderError(
    "PDF_UNAVAILABLE",
    "PDF generation is temporarily unavailable. Retry in a few seconds.",
    reason ? { reason } : undefined,
  ),
  timeout: () => new PdfRenderError(
    "PDF_TIMEOUT",
    "The PDF took too long to generate (limit 25 s). Simplify the template or reduce the data.",
  ),
};
