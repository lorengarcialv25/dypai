import mammoth from "mammoth";
import {
  buildExtractResult,
  truncateText,
  type FileExtractActionContext,
} from "../shared";

export const FileExtractDocxAction = {
  type: "docx",
  run: async (ctx: FileExtractActionContext) => {
    const { file, input, format } = ctx;
    const payload: Record<string, unknown> = {};

    if (input.output === "text" || input.output === "both") {
      const raw = await mammoth.extractRawText({ buffer: file.bytes });
      payload.text = truncateText(raw.value, input.max_chars);
      if (raw.messages.length > 0) {
        payload.warnings = raw.messages.map((message) => message.message);
      }
    }

    if (input.output === "html" || input.output === "both") {
      const html = await mammoth.convertToHtml({ buffer: file.bytes });
      payload.html = truncateText(html.value, input.max_chars);
      if (html.messages.length > 0) {
        payload.warnings = html.messages.map((message) => message.message);
      }
    }

    return buildExtractResult(format, file, payload);
  },
};
