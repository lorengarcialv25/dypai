import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { StorageClient } from "../../../../core/storage";

export const ListInputSchema = z.object({
  bucket: z.string().default("dypai-storage"),
  prefix: z.string().optional(),
  page: z.coerce.number().min(1).default(1),
  per_page: z.coerce.number().min(1).max(100).default(20),
});

export const DypaiStorageListNode = {
  type: "list",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context } = ctx;
    const validated = ListInputSchema.parse(input);
    const storageClient = new StorageClient(undefined, context.currentUser);

    const offset = (validated.page - 1) * validated.per_page;
    
    return await storageClient.listObjects(
      validated.bucket,
      validated.prefix,
      validated.per_page,
      offset
    );
  }
};
