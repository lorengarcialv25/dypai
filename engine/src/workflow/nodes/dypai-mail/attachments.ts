/**
 * attachments.ts — validation and loading of `dypai_mail` attachments.
 *
 * Accepted element shapes (contract v1 §4):
 *   1. { filename, content, content_type? }          base64 inline (historical)
 *   2. { storage: { bucket, path }, filename? }      file in the project's storage
 *   3. { storage: <pdf_render output> }              only `bucket` and `path` are read
 *
 * Anything else is rejected — in particular a top-level `path` (a remote URL
 * the email provider would fetch on our behalf) and unknown keys. Storage
 * bytes are always read through the project-scoped StorageClient, so the
 * project comes from the verified request context, never from the input.
 *
 * Everything here runs BEFORE the monthly quota is reserved: a bad attachment
 * must never burn a send.
 */
import * as path from "path";
import { StorageClient } from "../../../core/storage";
import { requestProjectIdStorage } from "../../../core/db";
import { isPoolMode } from "../../../core/pool-mode";
import { logger } from "../../../core/logger";

export const MAX_ATTACHMENTS = 10;
/** Base64 size of all attachments + body. Resend caps a message at 40 MB. */
export const MAX_MESSAGE_BYTES = 35 * 1024 * 1024;
/** Total time allowed to read every storage attachment. */
export const ATTACHMENT_LOAD_TIMEOUT_MS = 30_000;

const INLINE_KEYS = new Set(["filename", "content", "content_type"]);
const STORAGE_KEYS = new Set(["storage", "filename"]);
const MAX_FILENAME_LENGTH = 255;
const MAX_STORAGE_PATH_LENGTH = 1024;
const BASE64_RE = /^[A-Za-z0-9+/\-_\s]*={0,2}\s*$/;
/** `data:<mime>[;param=value…];base64,` — browsers hand files over like this. */
const DATA_URI_BASE64_RE = /^data:([^;,]*)((?:;[^;,]*)*?);base64,/i;
const CONTENT_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(\s*;.*)?$/;

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

/** Attachment as sent to the email provider. */
export interface ResendAttachment {
  filename: string;
  content: string;
  content_type?: string;
}

type AttachmentSpec =
  | { kind: "inline"; index: number; attachment: ResendAttachment }
  | { kind: "storage"; index: number; bucket: string; path: string; filename: string; contentType: string };

/** Minimal storage surface needed here (lets tests inject a fake). */
export interface AttachmentStorage {
  signDownload(bucket: string, name: string, expiresMinutes?: number, download?: boolean): Promise<any>;
}

export interface PrepareAttachmentsOptions {
  /** UTF-8 bytes of the email body (html or text), counted against the cap. */
  bodyBytes: number;
  /** Workflow cancellation. */
  abortSignal?: AbortSignal;
  /** Identity used to build the project-scoped StorageClient. */
  currentUser?: Record<string, any> | null;
  /** Override for tests. */
  storage?: AttachmentStorage;
  timeoutMs?: number;
}

/** Length of the base64 encoding of `n` raw bytes. */
export function base64Length(n: number): number {
  return 4 * Math.ceil(n / 3);
}

function fail(index: number, message: string): never {
  throw new Error(`Attachment #${index + 1}: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function checkFilename(index: number, value: unknown, field = "filename"): string {
  if (typeof value !== "string" || !value.trim()) fail(index, `'${field}' must be a non-empty string.`);
  const name = value.trim();
  if (name.length > MAX_FILENAME_LENGTH) fail(index, `'${field}' is longer than ${MAX_FILENAME_LENGTH} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(name)) fail(index, `'${field}' contains control characters.`);
  return name;
}

function isRemoteUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith("//");
}

function contentTypeFor(...names: string[]): string {
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (CONTENT_TYPES[ext]) return CONTENT_TYPES[ext];
  }
  return "application/octet-stream";
}

function parseStorageRef(index: number, item: Record<string, any>): AttachmentSpec {
  let ref = item.storage;
  // `{ storage: "${vars.pdf}" }` resolves to the step's output object; if a
  // template ever stringifies it, accept the JSON form too (same validation).
  if (typeof ref === "string" && ref.trim().startsWith("{")) {
    try {
      ref = JSON.parse(ref);
    } catch {
      /* falls through to the error below */
    }
  }
  if (!isPlainObject(ref)) {
    fail(index, "'storage' must be an object like { bucket, path } (for example the output of a PDF step).");
  }
  // Only bucket and path are read: the output of pdf_render (url, size, sha256,
  // ids, …) can be passed as-is and the rest is ignored on purpose.
  const bucket = ref.bucket;
  const objectPath = ref.path;
  if (typeof bucket !== "string" || !bucket.trim()) fail(index, "'storage.bucket' must be a non-empty string.");
  if (typeof objectPath !== "string" || !objectPath.trim()) fail(index, "'storage.path' must be a non-empty string.");
  const cleanBucket = bucket.trim();
  const cleanPath = objectPath.trim();
  if (cleanBucket.includes("/") || /[\u0000-\u001f\u007f]/.test(cleanBucket)) {
    fail(index, `'storage.bucket' is not a valid bucket name.`);
  }
  if (isRemoteUrl(cleanPath)) {
    fail(index, "'storage.path' must be a path inside a bucket of this project, not a URL.");
  }
  if (
    cleanPath.length > MAX_STORAGE_PATH_LENGTH ||
    cleanPath.startsWith("/") ||
    cleanPath.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(cleanPath) ||
    cleanPath.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    fail(index, `'storage.path' is not a valid object path.`);
  }

  const filename = item.filename !== undefined && item.filename !== null && item.filename !== ""
    ? checkFilename(index, item.filename)
    : checkFilename(index, path.posix.basename(cleanPath), "storage.path");

  return {
    kind: "storage",
    index,
    bucket: cleanBucket,
    path: cleanPath,
    filename,
    contentType: contentTypeFor(cleanPath, filename),
  };
}

function parseInline(index: number, item: Record<string, any>): AttachmentSpec {
  checkFilename(index, item.filename);
  let content = item.content;
  if (typeof content !== "string" || !content.trim()) {
    fail(index, "'content' must be a non-empty base64 string.");
  }
  // Compatibility: a base64 data URI (e.g. a file read in the browser) is
  // unwrapped; its MIME type is used when no content_type is given.
  let dataUriType: string | undefined;
  const dataUri = DATA_URI_BASE64_RE.exec(content);
  if (dataUri) {
    content = content.slice(dataUri[0].length);
    const mime = dataUri[1].trim();
    if (mime && CONTENT_TYPE_RE.test(mime)) dataUriType = mime;
    if (!content.trim()) fail(index, "'content' must be a non-empty base64 string.");
  }
  // Line breaks are fine (e.g. Postgres encode(…, 'base64') wraps every 76 chars).
  if (!BASE64_RE.test(content)) {
    fail(index, "'content' is not valid base64.");
  }
  // Historical pass-through: once validated, the element reaches the provider
  // as the flow wrote it (minus a data URI prefix).
  const attachment: ResendAttachment = { filename: item.filename, content };
  if (dataUriType && (item.content_type === undefined || item.content_type === null)) {
    attachment.content_type = dataUriType;
  }
  if (item.content_type !== undefined && item.content_type !== null) {
    const ct = item.content_type;
    if (typeof ct !== "string" || /[\r\n]/.test(ct) || !CONTENT_TYPE_RE.test(ct.trim())) {
      fail(index, "'content_type' must be a MIME type such as 'application/pdf'.");
    }
    attachment.content_type = ct;
  }
  return { kind: "inline", index, attachment };
}

function normalizeList(raw: unknown): unknown[] {
  if (raw === undefined || raw === null || raw === "") return [];
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("Attachments must be an array of attachment objects.");
    }
  }
  if (!Array.isArray(value)) throw new Error("Attachments must be an array of attachment objects.");
  return value;
}

/**
 * Validate the shape of every element without touching storage. Throws a
 * clear, numbered error on the first problem.
 */
export function parseAttachments(raw: unknown): AttachmentSpec[] {
  const list = normalizeList(raw);
  if (list.length > MAX_ATTACHMENTS) {
    throw new Error(`Too many attachments: ${list.length} (maximum ${MAX_ATTACHMENTS} per email).`);
  }
  return list.map((item, index) => {
    if (!isPlainObject(item)) fail(index, "must be an object.");
    if ("path" in item) {
      fail(
        index,
        "remote 'path' (URL) attachments are not supported. Save the file to storage and use { storage: { bucket, path } }, or pass base64 'content'.",
      );
    }
    const isStorage = "storage" in item;
    const allowed = isStorage ? STORAGE_KEYS : INLINE_KEYS;
    const unknown = Object.keys(item).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      const shape = isStorage ? "{ storage: { bucket, path }, filename? }" : "{ filename, content, content_type? }";
      fail(index, `unknown field(s) ${unknown.map((k) => `'${k}'`).join(", ")}. Expected ${shape}.`);
    }
    return isStorage ? parseStorageRef(index, item) : parseInline(index, item);
  });
}

class MessageTooLargeError extends Error {}

function sizeError(totalBase64: number): MessageTooLargeError {
  const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
  return new MessageTooLargeError(
    `Email too large: attachments (base64) plus body take ${mb(totalBase64)} MB; the maximum is ${mb(MAX_MESSAGE_BYTES)} MB. Send a link to the file instead.`,
  );
}

/** Download an object through a signed URL, never buffering more than `maxBytes`. */
async function readCapped(url: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const tooLarge = () => new MessageTooLargeError(
    `the file is larger than the space left in this email (${(maxBytes / (1024 * 1024)).toFixed(1)} MB; the whole email is limited to ${(MAX_MESSAGE_BYTES / (1024 * 1024)).toFixed(0)} MB in base64). Send a link to the file instead.`,
  );
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(res.status === 404 ? "file not found in storage." : `storage returned HTTP ${res.status}.`);
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller.abort();
      throw tooLarge();
    }
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        controller.abort();
        throw tooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } catch (error: any) {
    if (error instanceof MessageTooLargeError) throw error;
    if (signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new Error("timed out or was cancelled while reading the file from storage.");
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function describeStorageError(error: any): string {
  const status = error?.statusCode ?? error?.status;
  const name = error?.name;
  if (name === "BucketNotFoundError") return "bucket not found in this project.";
  if (status === 404 || /not found/i.test(String(error?.message))) return "file not found in this project's storage.";
  if (/access denied/i.test(String(error?.message))) return "access denied.";
  // Anything else is infrastructure: keep the detail in the engine logs only.
  logger.warn("[DYPAI Mail] storage attachment could not be signed", error);
  return "storage is not available right now; try again later.";
}

/**
 * Validate every attachment, enforce count/size limits and resolve storage
 * references into base64 content. Returns undefined when there is nothing to
 * attach. Must be called before reserving quota.
 */
export async function prepareAttachments(
  raw: unknown,
  options: PrepareAttachmentsOptions,
): Promise<ResendAttachment[] | undefined> {
  const specs = parseAttachments(raw);
  if (specs.length === 0) return undefined;

  // Inline content is already base64: count it before any download.
  let total = options.bodyBytes;
  for (const spec of specs) {
    if (spec.kind === "inline") total += spec.attachment.content.length;
  }
  if (total > MAX_MESSAGE_BYTES) throw sizeError(total);

  const storageSpecs = specs.filter((s): s is Extract<AttachmentSpec, { kind: "storage" }> => s.kind === "storage");
  const loaded = new Map<number, ResendAttachment>();

  if (storageSpecs.length > 0) {
    // Fail closed: a shared (pool) engine without a verified project context
    // must never fall back to a process-wide storage identity.
    if (isPoolMode() && !requestProjectIdStorage.getStore()) {
      throw new Error("Storage attachments are not available in this context (no project).");
    }
    const storage = options.storage ?? new StorageClient(undefined, options.currentUser ?? null);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? ATTACHMENT_LOAD_TIMEOUT_MS);
    const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, timeout]) : timeout;

    for (const spec of storageSpecs) {
      if (signal.aborted) fail(spec.index, "timed out or was cancelled while reading the file from storage.");
      const label = `${spec.bucket}/${spec.path}`;
      let signedUrl: string | undefined;
      try {
        const signed = await storage.signDownload(spec.bucket, spec.path, 5, false);
        signedUrl = signed?.signed_url;
      } catch (error) {
        fail(spec.index, `'${label}' could not be read: ${describeStorageError(error)}`);
      }
      if (!signedUrl) fail(spec.index, `'${label}' could not be read from storage.`);

      // Remaining budget expressed in raw bytes.
      const remainingBase64 = MAX_MESSAGE_BYTES - total;
      const maxRawBytes = Math.max(0, Math.floor(remainingBase64 / 4) * 3);
      let bytes: Buffer;
      try {
        bytes = await readCapped(signedUrl, maxRawBytes, signal);
      } catch (error: any) {
        fail(spec.index, `'${label}' could not be attached: ${error?.message || String(error)}`);
      }
      total += base64Length(bytes.byteLength);
      if (total > MAX_MESSAGE_BYTES) throw sizeError(total);
      loaded.set(spec.index, {
        filename: spec.filename,
        content: bytes.toString("base64"),
        content_type: spec.contentType,
      });
    }
  }

  return specs.map((spec) => (spec.kind === "inline" ? spec.attachment : loaded.get(spec.index)!));
}
