import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { StorageClient } from "../../../../core/storage";
import { logger } from "../../../../core/logger";
import * as path from "path";

const BooleanLikeSchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  return value;
}, z.boolean());

export const UploadInputSchema = z.object({
  bucket: z.string().default("dypai-storage"),
  file_path: z.string().optional(),
  storage_path: z.string().optional(),
  path: z.string().optional(),
  url: z.string().optional(),
  filename: z.string().optional(),
  content: z.any().optional(),
  client_upload: BooleanLikeSchema.default(true),
  content_type: z.string().optional(),
  size_bytes: z.coerce.number().optional(),
  prefix: z.string().optional(),
  confirm: BooleanLikeSchema.optional(),
  entity_id: z.string().optional(),
});

function firstString(...values: Array<unknown>) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function completedUploadPayload(result: any, filename: string, filePath: string, entityId?: string) {
  const storagePath = result.name || filePath;
  return {
    status: "completed",
    file_id: result.id,
    filename,
    file_path: filePath,
    storage_path: storagePath,
    // Hidden compatibility aliases. The public contract remains storage_path.
    url: storagePath,
    path: storagePath,
    size: result.size,
    mime_type: result.mime_type,
    entity_id: entityId,
  };
}

export const DypaiStorageUploadNode = {
  type: "upload",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context } = ctx;
    const validated = UploadInputSchema.parse(input);
    const storageClient = new StorageClient(undefined, context.currentUser);

    try {
      const filePath = firstString(validated.file_path, validated.path, validated.url);
      if (!filePath) {
        throw new Error("'file_path' is required for upload.");
      }

      if (!validated.content && validated.client_upload === false) {
        throw new Error("'content' is required when uploading from the API with client_upload=false.");
      }

      // --- MODO AUTOMÁTICO: si viene contenido, subimos directo ---
      if (validated.content) {
        let resolvedFilePath = filePath;
        let prefix = validated.prefix;
        if (!prefix && resolvedFilePath.includes("/")) {
          prefix = path.dirname(resolvedFilePath);
        }

        let fileBytes: Buffer | string | Uint8Array;
        let contentType = validated.content_type;

        const rawContent = validated.content;
        if (rawContent instanceof Buffer || rawContent instanceof Uint8Array) {
          fileBytes = rawContent;
        } else if (typeof rawContent === "string") {
          if (rawContent.startsWith("data:")) {
            const commaIndex = rawContent.indexOf(",");
            if (commaIndex !== -1) {
              const header = rawContent.substring(0, commaIndex);
              if (!contentType && header.includes(";")) {
                contentType = header.split(";")[0].split(":")[1];
              }
              const base64Data = rawContent.substring(commaIndex + 1);
              fileBytes = Buffer.from(base64Data, "base64");
            } else {
              fileBytes = Buffer.from(rawContent, "utf-8");
            }
          } else {
            fileBytes = Buffer.from(rawContent, "utf-8");
            if (!contentType) contentType = "text/plain";
          }
        } else {
          fileBytes = JSON.stringify(rawContent);
          if (!contentType) contentType = "application/json";
        }

        if (!contentType) {
          contentType = "application/octet-stream";
        }

        const filename = validated.filename || path.basename(resolvedFilePath);
        const result = await storageClient.uploadFile(
          validated.bucket,
          filename,
          fileBytes,
          contentType,
          prefix
        ) as any;

        return completedUploadPayload(result, filename, resolvedFilePath, validated.entity_id);
      }

      const confirmRequested = !!validated.confirm;

      // --- FASE 2: CONFIRMACIÓN ---
      if (confirmRequested) {
        const filename = validated.filename || path.basename(filePath);
        const storagePath = firstString(validated.storage_path, validated.path, validated.url, filePath);
        
        let result: any;
        for (let i = 0; i < 3; i++) {
          try {
            result = await storageClient.verifyUpload(
              validated.bucket,
              storagePath,
              filename,
              validated.content_type || "application/octet-stream",
              validated.size_bytes || 0,
              validated.prefix
            );
            if (result) break;
          } catch (e) {
            if (i < 2) await new Promise(resolve => setTimeout(resolve, 1500));
            else throw e;
          }
        }

        if (!result) {
          throw new Error("Could not verify the file in storage.");
        }

        return completedUploadPayload(result, filename, filePath, validated.entity_id);
      } 
      
      // --- FASE 1: PREPARACIÓN (URL FIRMADA) ---
      else {
        if (!validated.client_upload) {
          throw new Error("client_upload=false requires sending 'content'.");
        }

        if (!validated.content_type || !validated.size_bytes) {
          throw new Error("'content_type' and 'size_bytes' are required to prepare the upload.");
        }

        const result = await storageClient.signUpload(
          validated.bucket,
          path.basename(filePath),
          validated.content_type,
          validated.size_bytes,
          // A bare filename has dirname "."; passing it on yields keys like
          // "<project>/<bucket>/./file", whose signed URL browsers normalise
          // to "/file" before sending, so the S3 signature never matches (403).
          validated.prefix || (path.dirname(filePath) === "." ? undefined : path.dirname(filePath))
        ) as any;

        return {
          __workflow_control__: "stop",
          response: {
            status: "pending",
            upload_url: result.upload_url,
            // Hidden compatibility aliases. The public contract remains upload_url/storage_path.
            url: result.upload_url,
            method: result.method,
            headers: result.headers,
            filename: validated.filename || path.basename(filePath),
            file_path: filePath,
            storage_path: result.file_path,
            path: result.file_path,
            expires_in: result.expires_in,
          }
        };
      }
    } catch (error: any) {
      logger.error("Storage upload failed", error);
      throw new Error(`Upload failed: ${error.message}`);
    }
  }
};
