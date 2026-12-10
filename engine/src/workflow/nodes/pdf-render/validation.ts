/**
 * Input validation for `pdf_render` (contract v1 §1). Pure and cheap: runs before
 * any slot is reserved, any byte is downloaded or the renderer is called. The
 * fine-grained template budget lives in the renderer; these are the coarse
 * limits that protect the engine and the wire.
 */

import { PdfRenderError } from "../../../core/pdf-renderer/errors";
import type { PdfRendererOptions } from "../../../core/pdf-renderer/client";

export const PDF_LIMITS = {
  templateBytes: 256 * 1024,
  headerFooterBytes: 64 * 1024,
  dataBytes: 1024 * 1024,
  dataDepth: 16,
  arrayLength: 5_000,
  assetCount: 10,
  assetTotalBytes: 5 * 1024 * 1024,
  documentKeyChars: 200,
  marginMaxMm: 50,
  filenameChars: 100,
} as const;

export const ASSET_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESERVED_ASSET_NAMES = new Set(["index.html", "header.html", "footer.html"]);
const BUCKET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const REQUIRED_PATH_RE = /^[^.\s]+(\.[^.\s]+)*$/;
const MAX_REQUIRED_PATHS = 200;

export interface PdfAssetRef {
  name: string;
  bucket: string;
  path: string;
}

export interface ParsedPdfRenderInput {
  template: string;
  header: string | null;
  footer: string | null;
  data: Record<string, unknown>;
  required: string[];
  assets: PdfAssetRef[];
  documentKey: string | null;
  options: PdfRendererOptions;
  filename: string;
  outputBucket: string;
  signedUrl: boolean;
}

const invalid = (message: string, details?: Record<string, unknown>) =>
  new PdfRenderError("PDF_INPUT_INVALID", message, details);
const tooLarge = (message: string, limit: string) =>
  new PdfRenderError("PDF_INPUT_TOO_LARGE", message, { limit });

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Template-resolved values may arrive as JSON text; accept it for objects/arrays. */
function maybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!(text.startsWith("{") || text.startsWith("["))) return value;
  try {
    return JSON.parse(text);
  } catch {
    return value;
  }
}

function parseBoolean(name: string, value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  throw invalid(`'${name}' must be true or false.`);
}

function parseTemplate(name: string, value: unknown, maxBytes: number, required: boolean): string | null {
  if (value === undefined || value === null || (!required && value === "")) {
    if (required) throw invalid(`'${name}' is required: pass the HTML template as a string.`);
    return null;
  }
  if (typeof value !== "string") throw invalid(`'${name}' must be a string with the HTML template.`);
  if (required && value.trim() === "") throw invalid(`'${name}' is empty.`);
  const size = byteLength(value);
  if (size > maxBytes) {
    throw tooLarge(`'${name}' is ${Math.ceil(size / 1024)} KB; the limit is ${maxBytes / 1024} KB.`, name);
  }
  return value;
}

/** Depth/array checks iteratively so a hostile structure cannot blow the stack. */
function checkDataShape(data: Record<string, unknown>): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: data, depth: 1 }];
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (!value || typeof value !== "object") continue;
    if (depth > PDF_LIMITS.dataDepth) {
      throw tooLarge(`'data' is nested more than ${PDF_LIMITS.dataDepth} levels deep.`, "data_depth");
    }
    if (Array.isArray(value)) {
      if (value.length > PDF_LIMITS.arrayLength) {
        throw tooLarge(`'data' contains an array with ${value.length} items; the limit is ${PDF_LIMITS.arrayLength}.`, "data_array_length");
      }
      for (const item of value) stack.push({ value: item, depth: depth + 1 });
    } else {
      for (const item of Object.values(value)) stack.push({ value: item, depth: depth + 1 });
    }
  }
}

function parseData(value: unknown): Record<string, unknown> {
  const candidate = maybeJson(value);
  if (candidate === undefined || candidate === null || candidate === "") return {};
  if (!isPlainObject(candidate)) throw invalid("'data' must be an object.");
  checkDataShape(candidate);
  let json: string;
  try {
    json = JSON.stringify(candidate);
  } catch {
    throw invalid("'data' must contain only JSON values.");
  }
  const size = byteLength(json);
  if (size > PDF_LIMITS.dataBytes) {
    throw tooLarge(`'data' is ${Math.ceil(size / 1024)} KB as JSON; the limit is 1024 KB.`, "data_bytes");
  }
  // Normalize to plain JSON (drops undefined/functions) so the fingerprint is stable.
  return JSON.parse(json);
}

function parseRequired(value: unknown): string[] {
  const candidate = maybeJson(value);
  if (candidate === undefined || candidate === null || candidate === "") return [];
  if (!Array.isArray(candidate)) throw invalid("'required' must be a list of paths such as [\"invoice.number\"].");
  if (candidate.length > MAX_REQUIRED_PATHS) throw tooLarge(`'required' has more than ${MAX_REQUIRED_PATHS} paths.`, "required");
  return candidate.map((path) => {
    if (typeof path !== "string" || !REQUIRED_PATH_RE.test(path.trim())) {
      throw invalid(`'required' contains an invalid path: ${JSON.stringify(path)}.`);
    }
    const clean = path.trim();
    if (clean.split(".").some((segment) => FORBIDDEN_SEGMENTS.has(segment))) {
      throw invalid(`'required' path '${clean}' is not allowed.`);
    }
    return clean;
  });
}

/** Paths whose value is null, undefined or "" (own properties only). */
export function findMissingRequired(data: Record<string, unknown>, paths: string[]): string[] {
  const missing: string[] = [];
  for (const path of paths) {
    let current: unknown = data;
    for (const segment of path.split(".")) {
      if (current && typeof current === "object" && Object.prototype.hasOwnProperty.call(current, segment)) {
        current = (current as Record<string, unknown>)[segment];
      } else {
        current = undefined;
        break;
      }
    }
    if (current === undefined || current === null || current === "") missing.push(path);
  }
  return missing;
}

function parseAssets(value: unknown): PdfAssetRef[] {
  const candidate = maybeJson(value);
  if (candidate === undefined || candidate === null || candidate === "") return [];
  if (!isPlainObject(candidate)) throw invalid("'assets' must be an object: { \"logo.png\": { \"bucket\": \"...\", \"path\": \"...\" } }.");
  const entries = Object.entries(candidate);
  if (entries.length > PDF_LIMITS.assetCount) {
    throw tooLarge(`'assets' has ${entries.length} entries; the limit is ${PDF_LIMITS.assetCount}.`, "asset_count");
  }
  return entries.map(([name, ref]) => {
    if (!ASSET_NAME_RE.test(name) || RESERVED_ASSET_NAMES.has(name)) {
      throw invalid(`Asset name '${name}' is not allowed. Use lowercase letters, digits, '.', '_' or '-' (max 64), not index.html/header.html/footer.html.`, { asset: name });
    }
    if (!isPlainObject(ref)) throw invalid(`Asset '${name}' must be { "bucket": "...", "path": "..." }.`, { asset: name });
    const extra = Object.keys(ref).filter((key) => key !== "bucket" && key !== "path");
    if (extra.length) throw invalid(`Asset '${name}' only accepts 'bucket' and 'path' (got ${extra.join(", ")}).`, { asset: name });
    const bucket = typeof ref.bucket === "string" ? ref.bucket.trim() : "";
    const path = typeof ref.path === "string" ? ref.path.trim().replace(/^\/+/, "") : "";
    if (!BUCKET_RE.test(bucket)) throw invalid(`Asset '${name}' has an invalid bucket.`, { asset: name });
    if (!path || path.length > 1024 || path.includes("\0") || path.split("/").includes("..")) {
      throw invalid(`Asset '${name}' has an invalid path.`, { asset: name });
    }
    return { name, bucket, path };
  });
}

function parseLocale(value: unknown): string {
  if (value === undefined || value === null || value === "") return "es-ES";
  if (typeof value !== "string" || value.length > 35) throw invalid("'locale' must be a BCP-47 tag such as 'es-ES'.");
  try {
    const [canonical] = Intl.getCanonicalLocales(value.trim());
    if (!canonical) throw new Error("empty");
    return canonical;
  } catch {
    throw invalid(`'locale' '${value}' is not a valid BCP-47 tag (for example 'es-ES').`);
  }
}

function parseCurrency(value: unknown): string {
  if (value === undefined || value === null || value === "") return "EUR";
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!/^[A-Z]{3}$/.test(code)) throw invalid("'currency' must be an ISO 4217 code such as 'EUR'.");
  try {
    new Intl.NumberFormat("en", { style: "currency", currency: code });
  } catch {
    throw invalid(`'currency' '${code}' is not supported.`);
  }
  return code;
}

function parseTimezone(value: unknown): string {
  if (value === undefined || value === null || value === "") return "Europe/Madrid";
  if (typeof value !== "string" || value.length > 64) throw invalid("'timezone' must be an IANA zone such as 'Europe/Madrid'.");
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value.trim() }).resolvedOptions().timeZone;
  } catch {
    throw invalid(`'timezone' '${value}' is not a valid IANA zone (for example 'Europe/Madrid').`);
  }
}

function parsePaper(value: unknown): "A4" | "Letter" {
  if (value === undefined || value === null || value === "") return "A4";
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "a4") return "A4";
  if (normalized === "letter") return "Letter";
  throw invalid("'paper' must be 'A4' or 'Letter'.");
}

function parseMargins(value: unknown): PdfRendererOptions["margin_mm"] {
  const margins = { top: 15, right: 15, bottom: 15, left: 15 };
  const candidate = maybeJson(value);
  if (candidate === undefined || candidate === null || candidate === "") return margins;
  if (!isPlainObject(candidate)) throw invalid("'margin_mm' must be { top, right, bottom, left } in millimetres.");
  for (const [side, raw] of Object.entries(candidate)) {
    if (!(side in margins)) throw invalid(`'margin_mm' only accepts top, right, bottom and left (got '${side}').`);
    const mm = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isFinite(mm) || mm < 0 || mm > PDF_LIMITS.marginMaxMm) {
      throw invalid(`'margin_mm.${side}' must be a number between 0 and ${PDF_LIMITS.marginMaxMm}.`);
    }
    margins[side as keyof typeof margins] = mm;
  }
  return margins;
}

/**
 * Sanitize to `^[A-Za-z0-9._-]{1,100}\.pdf$`: accents folded, any other
 * character becomes '-', dot runs collapsed (storage strips '..'), `.pdf` added.
 */
export function sanitizeFilename(value: unknown): string {
  if (value === undefined || value === null || value === "") return "documento.pdf";
  if (typeof value !== "string") throw invalid("'filename' must be a string such as 'factura-2026-0142.pdf'.");
  let base = value.trim().normalize("NFD").replace(/[̀-ͯ]/g, "");
  base = base.replace(/\.pdf$/i, "");
  base = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").replace(/-{2,}/g, "-");
  base = base.replace(/^[-.]+|[-.]+$/g, "");
  base = base.slice(0, PDF_LIMITS.filenameChars - 4).replace(/[-.]+$/g, "");
  if (!base) throw invalid(`'filename' '${value}' has no usable characters (allowed: letters, digits, '.', '_', '-').`);
  const filename = `${base}.pdf`;
  if (!/^[A-Za-z0-9._-]{1,100}\.pdf$/.test(filename)) throw invalid(`'filename' '${value}' is not valid.`);
  return filename;
}

export function parsePdfRenderInput(input: Record<string, any>): ParsedPdfRenderInput {
  const operation = input.operation ?? "render_html";
  if (operation !== "render_html") throw invalid(`Unknown operation '${operation}'. The only operation is 'render_html'.`);

  const template = parseTemplate("template", input.template, PDF_LIMITS.templateBytes, true)!;
  const header = parseTemplate("header_template", input.header_template, PDF_LIMITS.headerFooterBytes, false);
  const footer = parseTemplate("footer_template", input.footer_template, PDF_LIMITS.headerFooterBytes, false);
  const data = parseData(input.data);
  const required = parseRequired(input.required);
  const assets = parseAssets(input.assets);

  let documentKey: string | null = null;
  if (input.document_key !== undefined && input.document_key !== null && input.document_key !== "") {
    if (typeof input.document_key !== "string" && typeof input.document_key !== "number") {
      throw invalid("'document_key' must be a string.");
    }
    documentKey = String(input.document_key).trim();
    if (!documentKey) throw invalid("'document_key' is empty.");
    if (documentKey.length > PDF_LIMITS.documentKeyChars) {
      throw tooLarge(`'document_key' is longer than ${PDF_LIMITS.documentKeyChars} characters.`, "document_key");
    }
  }

  const outputBucket = typeof input.output_bucket === "string" ? input.output_bucket.trim() : "";
  if (!outputBucket) throw invalid("'output_bucket' is required: the private bucket where the PDF is stored.");
  if (!BUCKET_RE.test(outputBucket)) throw invalid(`'output_bucket' '${outputBucket}' is not a valid bucket name.`);

  const missing = findMissingRequired(data, required);
  if (missing.length) {
    throw new PdfRenderError(
      "PDF_REQUIRED_MISSING",
      `Missing required data: ${missing.join(", ")}.`,
      { missing },
    );
  }

  return {
    template,
    header,
    footer,
    data,
    required,
    assets,
    documentKey,
    options: {
      paper: parsePaper(input.paper),
      landscape: parseBoolean("landscape", input.landscape, false),
      margin_mm: parseMargins(input.margin_mm),
      locale: parseLocale(input.locale),
      currency: parseCurrency(input.currency),
      timezone: parseTimezone(input.timezone),
    },
    filename: sanitizeFilename(input.filename),
    outputBucket,
    signedUrl: parseBoolean("signed_url", input.signed_url, false),
  };
}
