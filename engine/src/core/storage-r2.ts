/**
 * storage-r2.ts — Direct R2 storage via presigned URLs.
 *
 * Replaces the Rust storage sidecar. Generates presigned URLs for upload/download
 * for Cloudflare R2, and manages metadata in the project's storage schema.
 *
 * Frontend flow:
 *   1. POST /sign-upload → engine returns presigned PUT URL
 *   2. Frontend uploads through the configured file proxy using that URL
 *   3. POST /verify-upload → engine confirms and saves metadata
 *   4. POST /sign-download → engine returns presigned GET URL
 *   5. Frontend downloads through the configured file proxy
 *
 * The engine never touches the file bytes. Only signs URLs and manages metadata.
 */

import { S3Client, HeadObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { sql } from "./db";
import { logger } from "./logger";
import { currentProjectId } from "./current-project";
import { getSettings } from "./config";
import { rewriteStorageSignedUrl } from "./storage-signed-url";

const settings = getSettings();

// ─── S3/R2 Client ────────────────────────────────────────────────────────────

let s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!s3Client) {
    s3Client = new S3Client({
      // R2 accepts "auto"; other S3 providers (AWS, B2, Hetzner, Garage…)
      // verify the SigV4 region, so self-host sets the real one.
      region: process.env.CLOUDFLARE_R2_REGION?.trim() || "auto",
      endpoint: process.env.CLOUDFLARE_R2_ENDPOINT_URL || "",
      // file-proxy restores the account Host, so SigV4 must sign that Host
      // with the bucket in the path, not bucket.account.r2.cloudflarestorage.com.
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || "",
        secretAccessKey: process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || "",
      },
    });
  }
  return s3Client;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sanitizePath(segment: string): string {
  // Prevent path traversal: strip .., leading slashes, and null bytes
  return segment.replace(/\.\./g, "").replace(/^\/+/g, "").replace(/\0/g, "");
}

function buildPhysicalPath(projectId: string, bucketName: string, name: string, prefix?: string): string {
  const safeName = sanitizePath(name);
  const safeBucket = sanitizePath(bucketName);
  const base = `${projectId}/${safeBucket}`;
  if (prefix) {
    const safePrefix = sanitizePath(prefix).replace(/^\/|\/$/g, "");
    return `${base}/${safePrefix}/${safeName}`;
  }
  return `${base}/${safeName}`;
}

function stripPhysicalPrefix(physicalPath: string, projectId: string, bucketName: string): string {
  const prefix = `${projectId}/${bucketName}/`;
  if (physicalPath.startsWith(prefix)) {
    return physicalPath.slice(prefix.length);
  }
  return physicalPath;
}

/**
 * Tenant isolation (M4): the physical filePath is client-supplied, so reject any
 * path that does not live under this project's bucket prefix — otherwise a
 * client could HEAD or register an object belonging to another project.
 */
export function assertObjectPathInProject(filePath: string, projectId: string, bucketName: string): void {
  const prefix = `${projectId}/${bucketName}/`;
  if (typeof filePath !== "string" || !filePath.startsWith(prefix)) {
    throw Object.assign(
      new Error(`Invalid object path for bucket '${bucketName}'.`),
      { statusCode: 400 },
    );
  }
}

async function getBucketInfo(bucketName: string) {
  const [bucket] = await sql`
    SELECT * FROM storage.buckets WHERE name = ${bucketName}
  `;
  return bucket;
}

async function checkQuota(additionalBytes: number): Promise<void> {
  const [quota] = await sql`
    SELECT used_bytes, limit_bytes FROM storage.quota WHERE id = 1
  `;
  if (!quota) return; // No quota table = unlimited
  if (quota.limit_bytes <= 0) return; // 0 = unlimited
  if ((Number(quota.used_bytes) + additionalBytes) > Number(quota.limit_bytes)) {
    const usedGb = Number(quota.used_bytes) / (1024 * 1024 * 1024);
    const limitGb = Number(quota.limit_bytes) / (1024 * 1024 * 1024);
    throw Object.assign(
      new Error(`Storage quota exceeded. Used: ${usedGb.toFixed(2)} GB, Limit: ${limitGb.toFixed(1)} GB.`),
      { statusCode: 402 }
    );
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

export async function signUpload(params: {
  bucket: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  prefix?: string;
}) {
  await checkQuota(params.sizeBytes);

  const bucket = await getBucketInfo(params.bucket);
  if (!bucket) throw Object.assign(new Error(`Bucket '${params.bucket}' not found. Either the bucket slug is wrong or the bucket has not been created yet (use dypai_manage_storage to create it).`), { statusCode: 404 });

  const projectId = currentProjectId();
  const filePath = buildPhysicalPath(projectId, bucket.name, params.filename, params.prefix);

  const command = new PutObjectCommand({
    Bucket: bucket.provider_bucket,
    Key: filePath,
    ContentType: params.contentType,
  });

  // 15 min (cap máximo) — suficiente para uploads de 100 MB con conexión lenta,
  // lo bastante corto para limitar el blast radius si la URL se filtra.
  const uploadUrl = await getSignedUrl(getS3Client(), command, { expiresIn: 15 * 60 });

  return {
    upload_url: rewriteStorageSignedUrl(uploadUrl),
    method: "PUT",
    headers: { "Content-Type": params.contentType },
    file_path: filePath,
    public_url: null,
    expires_in: 300,
    max_size_bytes: 100 * 1024 * 1024,
  };
}

export async function verifyUpload(params: {
  bucket: string;
  filePath: string;
  originalFilename: string;
  contentType: string;
  sizeBytes: number;
  prefix?: string;
  ownerId?: string;
}) {
  const bucket = await getBucketInfo(params.bucket);
  if (!bucket) throw Object.assign(new Error(`Bucket '${params.bucket}' not found. Either the bucket slug is wrong or the bucket has not been created yet (use dypai_manage_storage to create it).`), { statusCode: 404 });

  const projectId = currentProjectId();

  // M4: filePath is client-supplied — never HEAD/register outside this project.
  assertObjectPathInProject(params.filePath, projectId, bucket.name);

  // HEAD to verify the object exists in R2 and read its REAL size.
  let verifiedSize: number | undefined;
  try {
    const command = new HeadObjectCommand({
      Bucket: bucket.provider_bucket,
      Key: params.filePath,
    });
    const head = await getS3Client().send(command);
    if (typeof head.ContentLength === "number") verifiedSize = head.ContentLength;
  } catch (err: any) {
    if (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) {
      throw Object.assign(new Error(`Object '${params.filePath}' not found in bucket '${params.bucket}'. Either the path is wrong or the file was never uploaded successfully.`), { statusCode: 404 });
    }
    // 403 = credentials allow PUT but not HEAD — continue (same as Rust impl)
    if (err.$metadata?.httpStatusCode !== 403) {
      logger.warn("[Storage] HEAD verification failed, continuing", err.message);
    }
  }

  // M3: account quota & stored size from the object's REAL size (HEAD) rather
  // than the client-supplied sizeBytes; fall back to the client value only when
  // HEAD could not read it (e.g. 403 PUT-only credentials).
  const effectiveSize = verifiedSize ?? params.sizeBytes;
  await checkQuota(effectiveSize);

  // Strip physical prefix to store logical name
  const logicalName = stripPhysicalPrefix(params.filePath, projectId, bucket.name);
  const metadata = { original_filename: params.originalFilename, prefix: params.prefix };
  const ownerId = params.ownerId || "00000000-0000-0000-0000-000000000000";

  // Upsert into storage.objects
  const [obj] = await sql`
    INSERT INTO storage.objects (bucket_id, name, owner, size, mime_type, metadata)
    VALUES (${bucket.id}, ${logicalName}, ${ownerId}::uuid, ${effectiveSize}, ${params.contentType}, ${JSON.stringify(metadata)}::jsonb)
    ON CONFLICT (bucket_id, name)
    DO UPDATE SET
      owner = EXCLUDED.owner,
      size = EXCLUDED.size,
      mime_type = EXCLUDED.mime_type,
      metadata = EXCLUDED.metadata,
      updated_at = NOW()
    RETURNING *
  `;

  return obj;
}

export async function signDownload(params: {
  bucket: string;
  name: string;
  expiresMinutes?: number;
  download?: boolean;
}) {
  const bucket = await getBucketInfo(params.bucket);
  if (!bucket) throw Object.assign(new Error(`Bucket '${params.bucket}' not found. Either the bucket slug is wrong or the bucket has not been created yet (use dypai_manage_storage to create it).`), { statusCode: 404 });

  // Find object by name or UUID
  let [obj] = await sql`
    SELECT * FROM storage.objects WHERE bucket_id = ${bucket.id} AND name = ${params.name}
  `;
  if (!obj) {
    [obj] = await sql`
      SELECT * FROM storage.objects WHERE bucket_id = ${bucket.id} AND id::text = ${params.name}
    `;
  }
  if (!obj) throw Object.assign(new Error(`Object '${params.name}' not found`), { statusCode: 404 });

  const projectId = currentProjectId();
  const physicalPath = buildPhysicalPath(projectId, bucket.name, obj.name);
  const expiresIn = (params.expiresMinutes || 15) * 60;

  // Build download filename
  let filename = obj.name.split("/").pop() || "file";
  if (obj.metadata?.original_filename) {
    filename = obj.metadata.original_filename;
  }

  const commandInput: any = {
    Bucket: bucket.provider_bucket,
    Key: physicalPath,
  };
  if (params.download !== false) {
    commandInput.ResponseContentDisposition = `attachment; filename="${filename}"`;
  }

  const command = new GetObjectCommand(commandInput);
  const signedUrl = await getSignedUrl(getS3Client(), command, { expiresIn });

  return {
    signed_url: rewriteStorageSignedUrl(signedUrl),
    expires_in: expiresIn,
    expires_minutes: params.expiresMinutes || 15,
  };
}

export async function listObjects(params: {
  bucket: string;
  prefix?: string;
  limit?: number;
  offset?: number;
}) {
  const bucket = await getBucketInfo(params.bucket);
  if (!bucket) throw Object.assign(new Error(`Bucket '${params.bucket}' not found. Either the bucket slug is wrong or the bucket has not been created yet (use dypai_manage_storage to create it).`), { statusCode: 404 });

  const limit = params.limit || 20;
  const offset = params.offset || 0;

  if (params.prefix) {
    return await sql`
      SELECT * FROM storage.objects
      WHERE bucket_id = ${bucket.id} AND name LIKE ${params.prefix + "%"}
      ORDER BY name LIMIT ${limit} OFFSET ${offset}
    `;
  }

  return await sql`
    SELECT * FROM storage.objects
    WHERE bucket_id = ${bucket.id}
    ORDER BY name LIMIT ${limit} OFFSET ${offset}
  `;
}

export async function listFolders(params: {
  bucket: string;
  prefix?: string;
  limit?: number;
  offset?: number;
}) {
  const bucket = await getBucketInfo(params.bucket);
  if (!bucket) throw Object.assign(new Error(`Bucket '${params.bucket}' not found. Either the bucket slug is wrong or the bucket has not been created yet (use dypai_manage_storage to create it).`), { statusCode: 404 });

  const limit = params.limit || 100;
  const offset = params.offset || 0;
  const prefixFilter = params.prefix ? params.prefix + "%" : "%";

  const rows = await sql`
    SELECT DISTINCT
      SPLIT_PART(name, '/', 1) as folder_name,
      COUNT(*) as object_count,
      SUM(size) as total_size
    FROM storage.objects
    WHERE bucket_id = ${bucket.id} AND name LIKE ${prefixFilter} AND name LIKE '%/%'
    GROUP BY folder_name
    ORDER BY folder_name
    LIMIT ${limit} OFFSET ${offset}
  `;

  return rows;
}

export async function getObjectInfo(params: { bucket: string; name: string; requiredPrefix?: string }) {
  const bucket = await getBucketInfo(params.bucket);
  if (!bucket) throw Object.assign(new Error(`Bucket '${params.bucket}' not found. Either the bucket slug is wrong or the bucket has not been created yet (use dypai_manage_storage to create it).`), { statusCode: 404 });

  const prefix = params.requiredPrefix ? `${params.requiredPrefix}/%` : null;
  const [obj] = prefix
    ? await sql`
        SELECT * FROM storage.objects
        WHERE bucket_id = ${bucket.id}
          AND (name = ${params.name} OR id::text = ${params.name})
          AND name LIKE ${prefix}
        LIMIT 1`
    : await sql`
        SELECT * FROM storage.objects
        WHERE bucket_id = ${bucket.id}
          AND (name = ${params.name} OR id::text = ${params.name})
        LIMIT 1`;
  if (!obj) throw Object.assign(new Error(`Object '${params.name}' not found in bucket '${params.bucket}'. The object metadata is missing in storage.objects.`), { statusCode: 404 });
  return obj;
}

export async function deleteObject(params: { bucket: string; name: string }) {
  const bucket = await getBucketInfo(params.bucket);
  if (!bucket) throw Object.assign(new Error(`Bucket '${params.bucket}' not found. Either the bucket slug is wrong or the bucket has not been created yet (use dypai_manage_storage to create it).`), { statusCode: 404 });

  const [obj] = await sql`
    DELETE FROM storage.objects WHERE bucket_id = ${bucket.id} AND name = ${params.name}
    RETURNING *
  `;
  if (!obj) throw Object.assign(new Error(`Object '${params.name}' not found in bucket '${params.bucket}'. Cannot delete an object that does not exist.`), { statusCode: 404 });

  // Delete from R2 (best effort)
  try {
    const projectId = currentProjectId();
    const physicalPath = buildPhysicalPath(projectId, bucket.name, obj.name);
    const command = new DeleteObjectCommand({
      Bucket: bucket.provider_bucket,
      Key: physicalPath,
    });
    await getS3Client().send(command);
  } catch (err: any) {
    logger.warn("[Storage] R2 delete failed (object may already be removed)", err.message);
  }

  return obj;
}

export async function getQuota() {
  const [quota] = await sql`
    SELECT used_bytes, limit_bytes FROM storage.quota WHERE id = 1
  `;
  if (!quota) return { used_bytes: 0, limit_bytes: 0, available_bytes: 0, usage_percent: 0 };

  const used = Number(quota.used_bytes);
  const limit = Number(quota.limit_bytes);
  return {
    used_bytes: used,
    limit_bytes: limit,
    available_bytes: Math.max(0, limit - used),
    usage_percent: limit > 0 ? (used / limit) * 100 : 0,
  };
}

export async function listBuckets() {
  return await sql`SELECT * FROM storage.buckets ORDER BY name`;
}

export async function getBucket(id: string) {
  const [bucket] = await sql`SELECT * FROM storage.buckets WHERE id::text = ${id} OR name = ${id}`;
  if (!bucket) throw Object.assign(new Error(`Bucket '${id}' not found. The id or slug does not match any existing bucket in this project.`), { statusCode: 404 });
  return bucket;
}

export async function deleteBucket(id: string) {
  const [bucket] = await sql`DELETE FROM storage.buckets WHERE id::text = ${id} RETURNING *`;
  if (!bucket) throw Object.assign(new Error(`Bucket '${id}' not found. Cannot delete a bucket that does not exist.`), { statusCode: 404 });
  return bucket;
}
