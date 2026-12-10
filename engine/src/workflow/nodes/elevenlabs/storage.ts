import { StorageClient } from "../../../core/storage";
import type { NodeExecutionContext } from "../types";
import { assertAudioSize, type OutputFormatInfo } from "./audio";

export const DEFAULT_BUCKET = "dypai-storage";
export const DEFAULT_PREFIX = "elevenlabs";
export const DEFAULT_EXPIRES_MINUTES = 1440; // 24h
export const MIN_EXPIRES_MINUTES = 5;
export const MAX_EXPIRES_MINUTES = 10080; // 7 days

export interface ResolvedBucket {
  storageClient: StorageClient;
  bucketName: string;
  bucketId: string | null;
}

export async function resolveBucket(
  ctx: NodeExecutionContext,
  requestedBucket?: string,
): Promise<ResolvedBucket> {
  const storageClient = new StorageClient(undefined, ctx.context.currentUser);
  let bucketName = (requestedBucket || DEFAULT_BUCKET).trim() || DEFAULT_BUCKET;
  let bucketId: string | null = null;

  try {
    const bucketRecord = (await storageClient.getBucket(bucketName)) as any;
    if (bucketRecord) {
      bucketName = bucketRecord.name || bucketName;
      bucketId = bucketRecord.id ?? null;
    }
  } catch (error: any) {
    if (error?.statusCode === 404) {
      throw new Error(
        `El bucket '${bucketName}' no existe en este proyecto. Créalo primero o indica un bucket válido (nombre o id).`,
      );
    }
    // Other resolution errors are re-evaluated on upload.
  }

  return { storageClient, bucketName, bucketId };
}

export function normalizeExpiresMinutes(raw?: number): number {
  return Math.min(
    Math.max(Number(raw) || DEFAULT_EXPIRES_MINUTES, MIN_EXPIRES_MINUTES),
    MAX_EXPIRES_MINUTES,
  );
}

export interface UploadGeneratedAudioArgs {
  storageClient: StorageClient;
  bucketName: string;
  bucketId: string | null;
  bytes: Buffer | Uint8Array;
  formatInfo: OutputFormatInfo;
  prefix?: string;
  filename?: string;
  expiresMinutes?: number;
  extras?: Record<string, unknown>;
}

export async function uploadGeneratedAudio(args: UploadGeneratedAudioArgs): Promise<Record<string, any>> {
  assertAudioSize(args.bytes, "Generated audio");

  const prefix = (args.prefix || DEFAULT_PREFIX).trim() || DEFAULT_PREFIX;
  const expiresMinutes = normalizeExpiresMinutes(args.expiresMinutes);
  const filename =
    (args.filename || "").trim() ||
    `${crypto.randomUUID()}.${args.formatInfo.extension}`;

  const uploaded = (await args.storageClient.uploadFile(
    args.bucketName,
    filename,
    args.bytes,
    args.formatInfo.mimeType,
    prefix,
  )) as any;

  const storagePath = uploaded?.name || `${prefix}/${filename}`;
  const signed = (await args.storageClient.signDownload(
    args.bucketName,
    storagePath,
    expiresMinutes,
    false,
  )) as any;
  const url = signed?.signed_url || signed?.url || signed?.signedUrl || null;

  return {
    status: "completed",
    url,
    file_id: uploaded?.id,
    file_path: storagePath,
    storage_path: storagePath,
    bucket: args.bucketName,
    bucket_id: args.bucketId ?? uploaded?.bucket_id ?? null,
    mime_type: uploaded?.mime_type || args.formatInfo.mimeType,
    size_bytes: uploaded?.size ?? args.bytes.byteLength,
    output_format: args.formatInfo.format,
    expires_in_minutes: expiresMinutes,
    ...(args.extras || {}),
  };
}
