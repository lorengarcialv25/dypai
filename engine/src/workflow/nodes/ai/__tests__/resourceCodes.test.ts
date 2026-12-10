import { describe, expect, it } from "bun:test";
import {
  PLATFORM_CREDIT_RESOURCE_MANAGED_AI,
  PLATFORM_CREDIT_RESOURCE_TRANSCRIPTION,
  platformResourceCodeForOutputMode,
} from "../resourceCodes";

describe("platformResourceCodeForOutputMode", () => {
  it("reports transcription under its own resource_code", () => {
    expect(platformResourceCodeForOutputMode("transcription")).toBe(
      PLATFORM_CREDIT_RESOURCE_TRANSCRIPTION,
    );
  });

  it("keeps every other output mode on managed_ai_runtime", () => {
    for (const mode of ["text", "structured", "stream", "image"] as const) {
      expect(platformResourceCodeForOutputMode(mode)).toBe(PLATFORM_CREDIT_RESOURCE_MANAGED_AI);
    }
  });

  it("does not collapse the two codes into one", () => {
    expect(PLATFORM_CREDIT_RESOURCE_TRANSCRIPTION).not.toBe(PLATFORM_CREDIT_RESOURCE_MANAGED_AI);
  });
});
