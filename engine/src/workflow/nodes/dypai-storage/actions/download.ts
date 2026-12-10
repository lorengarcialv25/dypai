import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { StorageClient } from "../../../../core/storage";

const BooleanLikeSchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  return value;
}, z.boolean());

export const DownloadInputSchema = z.object({
  bucket: z.string().default("dypai-storage"),
  file_path: z.string().optional(),
  file_id: z.string().optional(),
  expires_minutes: z.coerce.number().min(5).max(120).default(15),
  download: BooleanLikeSchema.default(true),
});

export const DypaiStorageDownloadNode = {
  type: "download",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context } = ctx;
    const validated = DownloadInputSchema.parse(input);
    const storageClient = new StorageClient(undefined, context.currentUser);

    if (!validated.file_id && !validated.file_path) {
      throw new Error("Cannot download: request must include 'file_id' or 'file_path'. The endpoint is configured correctly; the test or client call did not provide either input.");
    }

    let name = validated.file_path;

    // Si tenemos ID pero no path, buscar info del archivo para obtener el path
    if (validated.file_id && !name) {
      const info = await storageClient.getObjectInfo(validated.bucket, validated.file_id) as any;
      name = info.name;
    }

    if (!name) throw new Error("Could not determine the file path.");

    const result = await storageClient.signDownload(
      validated.bucket,
      name,
      validated.expires_minutes,
      validated.download
    );

    return result;
  }
};
