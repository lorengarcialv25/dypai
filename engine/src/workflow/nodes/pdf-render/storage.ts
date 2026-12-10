/**
 * Storage side of `pdf_render`: output bucket privacy, asset download (byte
 * counter + operation deadline) and the immutable per-attempt upload.
 *
 * Everything goes through the project-scoped `StorageClient` (pool mode: R2 with
 * the project's own `storage.*` tables and `<project_id>/` physical prefix), so a
 * flow can only read assets of, and write PDFs into, its own project.
 */

import { logger } from "../../../core/logger";
import { PdfRenderError, pdfErrors } from "../../../core/pdf-renderer/errors";
import type { PdfOperation } from "../../../core/pdf-renderer/operation";
import { sha256Hex } from "../../../core/pdf-renderer/documents";
import { PDF_LIMITS, type PdfAssetRef } from "./validation";

/** The subset of `StorageClient` the node uses (structurally compatible). */
export interface PdfStoragePort {
  getBucket(id: string): Promise<any>;
  signDownload(bucket: string, name: string, expiresMinutes?: number, download?: boolean): Promise<any>;
  signUpload(bucket: string, filename: string, contentType: string, sizeBytes: number, prefix?: string): Promise<any>;
  verifyUpload(bucket: string, filePath: string, filename: string, contentType: string, sizeBytes: number, prefix?: string): Promise<any>;
  deleteObject(bucket: string, name: string): Promise<any>;
}

function isNotFound(error: any): boolean {
  if (error?.name === "BucketNotFoundError") return true;
  if (error?.statusCode === 404) return true;
  return /\b404\b|not found/i.test(String(error?.message ?? ""));
}

export type BucketPrivacy = "private" | "public" | "unknown";

/**
 * How the engine knows a bucket is private: `storage.buckets.public` (pool mode,
 * read by `r2.getBucket`) and, defensively, the R2 provider bucket it maps to —
 * public buckets are backed by `CLOUDFLARE_R2_PUBLIC_BUCKET`
 * (see `routers/admin.ts` POST /storage/buckets).
 *
 * Anything we cannot classify is "unknown" and the caller fails closed.
 * TODO(HM-969): dedicated mode reads the bucket through the external Storage API
 * (`GET /storage/v1/bucket/:id`); its payload is assumed to carry `public` like
 * the pool row. If it does not, PDFs are refused there until confirmed.
 */
export function classifyBucket(
  bucket: any,
  publicProviderBucket: string = process.env.CLOUDFLARE_R2_PUBLIC_BUCKET || "dypai-public-storage",
): BucketPrivacy {
  if (!bucket || typeof bucket !== "object") return "unknown";
  if (bucket.public === true || bucket.public === "true") return "public";
  if (bucket.provider_bucket && bucket.provider_bucket === publicProviderBucket) return "public";
  if (bucket.public === false || bucket.public === "false") return "private";
  return "unknown";
}

export async function assertPrivateOutputBucket(storage: PdfStoragePort, bucketName: string): Promise<void> {
  let bucket: any;
  try {
    bucket = await storage.getBucket(bucketName);
  } catch (error: any) {
    if (isNotFound(error)) {
      throw new PdfRenderError("PDF_INPUT_INVALID", `Output bucket '${bucketName}' does not exist. Create it as a private bucket first.`, { bucket: bucketName });
    }
    logger.warn(`[pdf] could not read output bucket: ${error?.message ?? error}`);
    throw pdfErrors.unavailable("storage");
  }
  // getBucket also matches by id; make sure we talk about the bucket we were given.
  if (bucket?.name && bucket.name !== bucketName) {
    throw new PdfRenderError("PDF_INPUT_INVALID", `Output bucket '${bucketName}' does not exist. Use the bucket name.`, { bucket: bucketName });
  }
  const privacy = classifyBucket(bucket);
  if (privacy === "public") {
    throw new PdfRenderError("PDF_INPUT_INVALID", `Output bucket '${bucketName}' is public. PDFs can only be stored in a private bucket.`, { bucket: bucketName });
  }
  if (privacy !== "private") {
    throw new PdfRenderError("PDF_INPUT_INVALID", `Could not confirm that bucket '${bucketName}' is private. Use a private bucket.`, { bucket: bucketName });
  }
}

export type AssetKind = "png" | "jpeg" | "webp" | "svg";

/** Detect the image type from its bytes (the name/extension is not trusted). */
export function detectAssetKind(bytes: Uint8Array): AssetKind | null {
  const starts = (sig: number[], at = 0) => sig.every((byte, i) => bytes[at + i] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (starts([0xff, 0xd8, 0xff])) return "jpeg";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "webp";
  let text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 2048)).replace(/^﻿/, "");
  for (;;) {
    const trimmed = text.trimStart();
    const prolog = /^(<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg[^>]*>)/i.exec(trimmed);
    if (!prolog) {
      text = trimmed;
      break;
    }
    text = trimmed.slice(prolog[0].length);
  }
  return /^<svg[\s>]/i.test(text) ? "svg" : null;
}

export interface DownloadedAsset {
  name: string;
  bytes: Uint8Array;
  sha256: string;
  kind: AssetKind;
}

const assetError = (name: string, message: string) => new PdfRenderError("PDF_ASSET_ERROR", message, { asset: name });

async function readWithBudget(response: Response, budget: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > budget) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.byteLength > budget ? null : bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > budget) {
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

/**
 * Download every asset of the manifest, sequentially, counting bytes against the
 * 5 MB total and honouring the operation signal (deadline / cancellation).
 */
export async function downloadAssets(args: {
  storage: PdfStoragePort;
  assets: PdfAssetRef[];
  op: PdfOperation;
  fetchImpl?: typeof fetch;
}): Promise<DownloadedAsset[]> {
  const doFetch = args.fetchImpl ?? globalThis.fetch;
  const out: DownloadedAsset[] = [];
  let used = 0;

  for (const asset of args.assets) {
    args.op.throwIfAborted();
    let signed: any;
    try {
      signed = await args.storage.signDownload(asset.bucket, asset.path, 2, false);
    } catch (error: any) {
      if (isNotFound(error)) throw assetError(asset.name, `Asset '${asset.name}' was not found at ${asset.bucket}/${asset.path}.`);
      args.op.throwIfAborted();
      logger.warn(`[pdf] asset sign failed: ${error?.message ?? error}`);
      throw pdfErrors.unavailable("storage");
    }
    const url = signed?.signed_url;
    if (typeof url !== "string" || !url) throw pdfErrors.unavailable("storage");

    let response: Response;
    try {
      response = await doFetch(url, { method: "GET", signal: args.op.signal });
    } catch (error: any) {
      args.op.throwIfAborted();
      logger.warn(`[pdf] asset download failed: ${error?.message ?? error}`);
      throw pdfErrors.unavailable("storage");
    }
    if (response.status === 404 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw assetError(asset.name, `Asset '${asset.name}' was not found at ${asset.bucket}/${asset.path}.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw pdfErrors.unavailable("storage");
    }

    let bytes: Uint8Array | null;
    try {
      bytes = await readWithBudget(response, PDF_LIMITS.assetTotalBytes - used);
    } catch (error) {
      args.op.throwIfAborted();
      throw pdfErrors.unavailable("storage");
    }
    if (!bytes) {
      throw assetError(asset.name, `Assets exceed the 5 MB total (reached while reading '${asset.name}').`);
    }
    used += bytes.byteLength;
    const kind = detectAssetKind(bytes);
    if (!kind) {
      throw assetError(asset.name, `Asset '${asset.name}' is not a PNG, JPEG, SVG or WebP image.`);
    }
    out.push({ name: asset.name, bytes, sha256: sha256Hex(bytes), kind });
  }
  return out;
}

/**
 * Upload the PDF to its own immutable object `prefix/filename` (the prefix
 * contains a fresh attempt UUID, so no other attempt can collide with it).
 */
export async function uploadAttempt(args: {
  storage: PdfStoragePort;
  bucket: string;
  prefix: string;
  filename: string;
  pdf: Uint8Array;
  op: PdfOperation;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const doFetch = args.fetchImpl ?? globalThis.fetch;
  const contentType = "application/pdf";
  const size = args.pdf.byteLength;
  try {
    const signed = await args.storage.signUpload(args.bucket, args.filename, contentType, size, args.prefix);
    args.op.throwIfAborted();
    const uploadUrl = signed?.upload_url;
    const filePath = signed?.file_path;
    if (typeof uploadUrl !== "string" || typeof filePath !== "string") throw new Error("invalid sign-upload response");
    const response = await doFetch(uploadUrl, {
      method: signed.method || "PUT",
      headers: { "Content-Type": contentType, ...(signed.headers || {}) },
      body: args.pdf,
      signal: args.op.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`upload HTTP ${response.status}`);
    }
    args.op.throwIfAborted();
    await args.storage.verifyUpload(args.bucket, filePath, args.filename, contentType, size, args.prefix);
  } catch (error: any) {
    args.op.throwIfAborted();
    if (error instanceof PdfRenderError) throw error;
    if (error?.statusCode === 402 || /quota/i.test(String(error?.message ?? ""))) {
      throw new PdfRenderError("PDF_UNAVAILABLE", "The project's storage quota is full. Free space or upgrade the plan, then retry.", { reason: "storage_quota" });
    }
    logger.warn(`[pdf] upload failed: ${error?.message ?? error}`);
    throw pdfErrors.unavailable("storage");
  }
}
