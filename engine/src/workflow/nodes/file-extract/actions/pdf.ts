import { extractText } from "unpdf";
import {
  buildExtractResult,
  truncateText,
  type FileExtractActionContext,
} from "../shared";

export const FileExtractPdfAction = {
  type: "pdf",
  run: async (ctx: FileExtractActionContext) => {
    const { file, input, format } = ctx;
    const { text, totalPages } = await extractText(new Uint8Array(file.bytes), {
      mergePages: true,
    });

    return buildExtractResult(format, file, {
      text: truncateText(text, input.max_chars),
      metadata: {
        pages: totalPages,
      },
    });
  },
};
