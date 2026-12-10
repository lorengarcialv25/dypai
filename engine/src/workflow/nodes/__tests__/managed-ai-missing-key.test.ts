import { afterEach, describe, expect, it } from "bun:test";
import { resolveManagedAIApiKey } from "../ai/managed";
import { getSettings } from "../../../core/config";

// Self-hosted servers have no platform OpenRouter key: the error must say what
// to use instead (own-key providers, or OpenRouter through http_request).
const settings = getSettings();
const originalKey = settings.OPENROUTER_API_KEY;
afterEach(() => { settings.OPENROUTER_API_KEY = originalKey; });

describe("resolveManagedAIApiKey", () => {
  it("returns the platform key when configured", () => {
    settings.OPENROUTER_API_KEY = "synthetic";
    expect(resolveManagedAIApiKey()).toBe("synthetic");
  });

  it("without a key, explains the alternatives", () => {
    settings.OPENROUTER_API_KEY = "";
    expect(() => resolveManagedAIApiKey()).toThrow(/no está disponible en este servidor/);
    expect(() => resolveManagedAIApiKey()).toThrow(/'openai', 'anthropic' o 'gemini'/);
    expect(() => resolveManagedAIApiKey()).toThrow(/http_request/);
  });
});
