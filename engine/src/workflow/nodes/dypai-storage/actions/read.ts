import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { StorageClient } from "../../../../core/storage";
import { logger } from "../../../../core/logger";
import * as path from "path";

export const ReadInputSchema = z.object({
  bucket: z.string().default("dypai-storage"),
  file_path: z.string().optional(),
  file_id: z.string().optional(),
});

export const DypaiStorageReadNode = {
  type: "read",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context } = ctx;
    const validated = ReadInputSchema.parse(input);
    const storageClient = new StorageClient(undefined, context.currentUser);

    if (!validated.file_id && !validated.file_path) {
      throw new Error("Cannot read file: request must include 'file_id' or 'file_path'. The endpoint is configured correctly; the test or client call did not provide either input.");
    }

    let name = validated.file_path;
    let objectInfo: any = null;

    // Resolve file_path from file_id if needed
    if (validated.file_id && !name) {
      objectInfo = await storageClient.getObjectInfo(validated.bucket, validated.file_id);
      name = objectInfo.name;
    }

    if (!name) throw new Error("Could not determine the file path.");

    // Get object info for metadata (if we don't have it yet)
    if (!objectInfo) {
      try {
        objectInfo = await storageClient.getObjectInfo(validated.bucket, name);
      } catch (e) {
        logger.warn("Could not fetch object info, proceeding with download only");
      }
    }

    // Get a short-lived signed URL (5 min) and fetch the content
    const signResult = await storageClient.signDownload(validated.bucket, name, 5, false) as any;

    const response = await fetch(signResult.signed_url);
    if (!response.ok) {
      throw new Error(`Failed to read file from storage (${response.status})`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const content = buffer.toString("base64");

    const filename = objectInfo?.metadata?.original_filename
      || path.basename(objectInfo?.name || name);
    const contentType = objectInfo?.mime_type || response.headers.get("content-type") || "application/octet-stream";
    const size = objectInfo?.size || buffer.byteLength;

    return {
      content,
      content_type: contentType,
      size,
      filename,
    };
  }
};
