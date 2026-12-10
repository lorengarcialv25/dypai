import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { StorageClient } from "../../../../core/storage";

export const DeleteInputSchema = z.object({
  bucket: z.string().default("dypai-storage"),
  file_path: z.string().optional(),
  file_id: z.string().optional(),
});

export const DypaiStorageDeleteNode = {
  type: "delete",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context } = ctx;
    const validated = DeleteInputSchema.parse(input);
    const storageClient = new StorageClient(undefined, context.currentUser);

    if (!validated.file_id && !validated.file_path) {
      throw new Error("Cannot delete file: request must include 'file_id' or 'file_path'. The endpoint is configured correctly; the test or client call did not provide either input.");
    }

    let name = validated.file_path;

    if (validated.file_id && !name) {
      const info = await storageClient.getObjectInfo(validated.bucket, validated.file_id) as any;
      name = info.name;
    }

    if (!name) throw new Error("Could not determine the file path.");

    return await storageClient.deleteObject(validated.bucket, name);
  }
};
