import { describe, it, expect, spyOn, afterEach, afterAll, mock } from "bun:test";
import { mockContext } from "./helpers";
import {
  ASPECT_RATIOS,
  buildGenerationPrompt,
  dataUrlFromValue,
  decodeDataUrl,
  DEFAULT_IMAGE_MODEL,
  extractActualCostUsd,
  extractImageDataUrl,
  imageCreditsFromUsd,
  IMAGE_MODEL_VALUES,
  IMAGE_SIZES,
  imageModalitiesForModel,
  imageSizeForModel,
  MAX_CREDITS_PER_IMAGE,
  MAX_IMAGE_BYTES,
  referenceImageCostUsd,
} from "../image-generation/models";

// Capture the REAL modules before mocking. Bun's `mock.module` is global and
// persists across test files, so we restore them in afterAll to avoid leaking
// these stubs into other suites (e.g. catalog/schema tests that resolve nodes).
import * as realManaged from "../ai/managed";
import * as realStorage from "../../../core/storage";

// ── Mocks for run() (must be registered before importing the node) ──────
let enforceCalls: string[] = [];
let enforceEstimates: Array<number | undefined> = [];
let recordedUsage: any = null;
let getBucketImpl: (id: string) => Promise<any> = async (id: string) => ({
  id: "bucket-uuid-1",
  name: id,
  public: false,
});

mock.module("../ai/managed", () => ({
  MANAGED_OPENROUTER_PROVIDER: "openrouter",
  enforceManagedImagePolicy: async (model: string, estimatedCredits?: number) => {
    enforceCalls.push(model);
    enforceEstimates.push(estimatedCredits);
    return { enabled: true, organizationId: "org-1" };
  },
  resolveManagedAIApiKey: () => "test-key",
  fetchOpenRouterGenerationCostUsd: async () => 0,
  recordManagedAIUsage: async (usage: any) => {
    recordedUsage = usage;
    return {
      openrouter_cost_usd: usage.openrouterCostUsd,
      charged_usd: 0.5,
      included_applied_usd: 0.5,
      billable_usd: 0,
      ai_credits_charged: 0.5,
      ai_credits_remaining: 99,
    };
  },
}));

mock.module("../../../core/storage", () => ({
  StorageClient: class {
    async getBucket(id: string) {
      return getBucketImpl(id);
    }
    async uploadFile(_bucket: string, filename: string, content: any) {
      return {
        id: "file-123",
        name: `ai-images/${filename}`,
        size: content?.length ?? 0,
        mime_type: "image/png",
        bucket_id: "bucket-uuid-1",
      };
    }
    async signDownload(_bucket: string, name: string) {
      return { signed_url: `https://signed.example/${name}`, expires_in: 86400 };
    }
  },
}));

const { ImageGenerationNode } = await import("../image-generation");

// Restore the real modules so these mocks don't leak into other test files.
afterAll(() => {
  mock.module("../ai/managed", () => ({ ...realManaged }));
  mock.module("../../../core/storage", () => ({ ...realStorage }));
});

// 1x1-ish PNG header bytes — non-empty, decodes fine for the upload path.
const TINY_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";

function openRouterResponse(body: any, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  enforceCalls = [];
  enforceEstimates = [];
  recordedUsage = null;
  getBucketImpl = async (id: string) => ({ id: "bucket-uuid-1", name: id, public: false });
  (globalThis.fetch as any)?.mockRestore?.();
});

// ════════════════════════════════════════════════════════════════════
//  Pure helpers (ported from the MCP)
// ════════════════════════════════════════════════════════════════════

describe("models: catalog", () => {
  it("default model is in the catalog", () => {
    expect(IMAGE_MODEL_VALUES.has(DEFAULT_IMAGE_MODEL)).toBe(true);
  });

  it("exposes 14 models", () => {
    expect(IMAGE_MODEL_VALUES.size).toBe(14);
  });
});

describe("models: imageModalitiesForModel", () => {
  it("flux models are image-only", () => {
    expect(imageModalitiesForModel("black-forest-labs/flux.2-pro")).toEqual(["image"]);
    expect(imageModalitiesForModel("black-forest-labs/flux-schnell")).toEqual(["image"]);
  });

  it("recraft/ prefix is image-only", () => {
    expect(imageModalitiesForModel("recraft/recraft-v3")).toEqual(["image"]);
  });

  it("gemini / others request image+text", () => {
    expect(imageModalitiesForModel("google/imagen-4")).toEqual(["image", "text"]);
    expect(imageModalitiesForModel("ideogram/ideogram-v3-quality")).toEqual(["image", "text"]);
  });
});

describe("models: imageSizeForModel", () => {
  it("google large → 2K, otherwise 1K", () => {
    expect(imageSizeForModel("google/imagen-4", "large")).toBe("2K");
    expect(imageSizeForModel("google/imagen-4", "medium")).toBe("1K");
  });

  it("flux → 1K for any size", () => {
    expect(imageSizeForModel("black-forest-labs/flux.2-pro", "small")).toBe("1K");
    expect(imageSizeForModel("black-forest-labs/flux.2-pro", "large")).toBe("1K");
  });

  it("unknown providers → null (omit image_size)", () => {
    expect(imageSizeForModel("ideogram/ideogram-v3-quality", "medium")).toBeNull();
  });
});

describe("models: buildGenerationPrompt", () => {
  it("includes the visual request and guardrails", () => {
    const out = buildGenerationPrompt({ prompt: "a red fox", aspectRatio: "16:9" });
    expect(out).toContain("Aspect ratio: 16:9");
    expect(out).toContain("Visual request: a red fox");
    expect(out).toContain("No watermarks");
  });

  it("includes style and negative prompt only when provided", () => {
    const withExtras = buildGenerationPrompt({
      prompt: "a fox",
      aspectRatio: "1:1",
      style: "watercolor",
      negativePrompt: "text",
    });
    expect(withExtras).toContain("Style direction: watercolor");
    expect(withExtras).toContain("Avoid: text");

    const without = buildGenerationPrompt({ prompt: "a fox", aspectRatio: "1:1" });
    expect(without).not.toContain("Style direction:");
    expect(without).not.toContain("Avoid:");
  });
});

describe("models: extractImageDataUrl", () => {
  it("reads from message.images[].image_url.url", () => {
    const url = extractImageDataUrl({
      choices: [{ message: { images: [{ image_url: { url: TINY_PNG_DATA_URL } }] } }],
    });
    expect(url).toBe(TINY_PNG_DATA_URL);
  });

  it("reads from message.content[] parts", () => {
    const url = extractImageDataUrl({
      choices: [{ message: { content: [{ type: "image_url", image_url: TINY_PNG_DATA_URL }] } }],
    });
    expect(url).toBe(TINY_PNG_DATA_URL);
  });

  it("throws when there are no choices", () => {
    expect(() => extractImageDataUrl({})).toThrow(/choices/);
  });

  it("throws when no image is present", () => {
    expect(() => extractImageDataUrl({ choices: [{ message: { content: [{ type: "text", text: "hi" }] } }] })).toThrow(
      /no devolvió ninguna imagen/
    );
  });
});

describe("models: dataUrlFromValue", () => {
  it("accepts a plain data-url string", () => {
    expect(dataUrlFromValue(TINY_PNG_DATA_URL)).toBe(TINY_PNG_DATA_URL);
  });
  it("ignores non-image strings and unrelated objects", () => {
    expect(dataUrlFromValue("https://example.com/x.png")).toBeNull();
    expect(dataUrlFromValue({ foo: "bar" })).toBeNull();
  });
});

describe("models: decodeDataUrl", () => {
  it("decodes a valid png data url", () => {
    const { bytes, mime, extension } = decodeDataUrl(TINY_PNG_DATA_URL);
    expect(mime).toBe("image/png");
    expect(extension).toBe("png");
    expect(bytes.length).toBeGreaterThan(0);
  });

  it("normalizes jpg → jpeg and extension jpg", () => {
    const { mime, extension } = decodeDataUrl("data:image/jpg;base64,/9j/4AAQSkZJRg==");
    expect(mime).toBe("image/jpeg");
    expect(extension).toBe("jpg");
  });

  it("rejects unsupported / malformed data urls", () => {
    expect(() => decodeDataUrl("data:image/gif;base64,AAAA")).toThrow();
    expect(() => decodeDataUrl("not-a-data-url")).toThrow();
  });

  it("rejects empty payloads", () => {
    expect(() => decodeDataUrl("data:image/png;base64,")).toThrow();
  });

  it("MAX_IMAGE_BYTES is 8MB", () => {
    expect(MAX_IMAGE_BYTES).toBe(8 * 1024 * 1024);
  });
});

describe("models: extractActualCostUsd", () => {
  it("reads provider_cost_usd / openrouter_cost_usd / cost", () => {
    expect(extractActualCostUsd({ usage: { provider_cost_usd: 0.045 } })).toBe(0.045);
    expect(extractActualCostUsd({ usage: { openrouter_cost_usd: 0.03 } })).toBe(0.03);
    expect(extractActualCostUsd({ usage: { cost: 0.02 } })).toBe(0.02);
  });
  it("returns 0 when missing", () => {
    expect(extractActualCostUsd({})).toBe(0);
    expect(extractActualCostUsd({ usage: { cost: 0 } })).toBe(0);
  });
});

describe("models: credits (MCP-equivalent pricing)", () => {
  it("charges round(usd / 0.13, 6) like the MCP", () => {
    expect(imageCreditsFromUsd(0.045, 0.13)).toBeCloseTo(0.346154, 6); // flux.2-pro
    expect(imageCreditsFromUsd(0.09, 0.13)).toBeCloseTo(0.692308, 6);
  });
  it("defaults the rate to 0.13 when omitted", () => {
    expect(imageCreditsFromUsd(0.045)).toBeCloseTo(0.346154, 6);
  });
  it("clamps to the per-image cap and floors at 0", () => {
    expect(imageCreditsFromUsd(100, 0.13)).toBe(MAX_CREDITS_PER_IMAGE);
    expect(imageCreditsFromUsd(0, 0.13)).toBe(0);
  });
  it("reference cost: table value, gemini large ×1.35, unknown → fallback", () => {
    expect(referenceImageCostUsd("black-forest-labs/flux.2-pro", "medium")).toBe(0.045);
    expect(referenceImageCostUsd("google/imagen-4", "large")).toBeCloseTo(0.054, 6); // 0.04 × 1.35
    expect(referenceImageCostUsd("google/imagen-4", "medium")).toBe(0.04);
    expect(referenceImageCostUsd("unknown/model", "medium")).toBe(0.05);
  });
});

// ════════════════════════════════════════════════════════════════════
//  Node validation
// ════════════════════════════════════════════════════════════════════

describe("ImageGenerationNode.validate", () => {
  it("accepts a valid config", () => {
    const issues = ImageGenerationNode.validate?.({
      prompt: "a fox",
      model: DEFAULT_IMAGE_MODEL,
      aspect_ratio: "16:9",
      size: "medium",
      expires_minutes: 60,
    });
    expect(issues).toEqual([]);
  });

  it("rejects an empty prompt", () => {
    const issues = ImageGenerationNode.validate?.({ prompt: "   ", model: DEFAULT_IMAGE_MODEL });
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ error: "parameter_missing" })]));
  });

  it("rejects an invalid aspect ratio and size", () => {
    const issues = ImageGenerationNode.validate?.({ prompt: "x", aspect_ratio: "5:5", size: "huge" }) ?? [];
    expect(issues.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects out-of-range expires_minutes", () => {
    const issues = ImageGenerationNode.validate?.({ prompt: "x", expires_minutes: 99999 });
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ error: "invalid_parameter" })]));
  });

  it("allows placeholders without complaining", () => {
    const issues = ImageGenerationNode.validate?.({
      prompt: "${input.prompt}",
      model: "${input.model}",
      aspect_ratio: "${input.ar}",
    });
    expect(issues).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════
//  Node run()
// ════════════════════════════════════════════════════════════════════

describe("ImageGenerationNode.run", () => {
  it("generates, uploads, and returns a signed URL + billing", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      openRouterResponse({
        id: "gen-abc",
        choices: [{ message: { images: [{ image_url: { url: TINY_PNG_DATA_URL } }] } }],
        usage: { cost: 0.045 },
      })
    );

    // The model is NOT configurable: even if a caller passes one, the platform default wins.
    const ctx = mockContext({ prompt: "a calm gradient", model: "google/imagen-4", size: "large" });
    const result = await ImageGenerationNode.run(ctx);

    // Hit OpenRouter chat/completions with the ported body.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0] as [string, any];
    expect(calledUrl).toContain("/chat/completions");
    const sentBody = JSON.parse(calledInit.body);
    expect(sentBody.model).toBe(DEFAULT_IMAGE_MODEL); // input "google/imagen-4" ignored — platform model used
    expect(sentBody.image_config.image_size).toBe("1K"); // flux (not imagen → would be 2K)
    expect(sentBody.modalities).toEqual(["image"]);
    expect(sentBody.image_config.aspect_ratio).toBe("16:9");

    // Pre-flight policy enforced for the right model, with the estimated credits
    // (MCP-parity: balance ≥ estimate before generating). flux ref $0.045 / 0.13.
    expect(enforceCalls).toEqual([DEFAULT_IMAGE_MODEL]);
    expect(enforceEstimates[0]).toBeCloseTo(0.346154, 6);

    // Output shape.
    expect(result.url).toContain("https://signed.example/");
    expect(result.file_id).toBe("file-123");
    expect(result.bucket).toBe("dypai-storage");
    expect(result.bucket_id).toBe("bucket-uuid-1");
    expect(result.mime_type).toBe("image/png");
    expect(result.model).toBe(DEFAULT_IMAGE_MODEL);
    expect(result.managed_ai_billing).toBeTruthy();
    expect(result.managed_ai_billing.ai_credits_charged).toBe(0.5);

    // Billing recorded with the real cost and image output mode.
    expect(recordedUsage.outputMode).toBe("image");
    expect(recordedUsage.openrouterCostUsd).toBe(0.045);
    expect(recordedUsage.creditsOverride).toBeCloseTo(0.346154, 6); // round(0.045/0.13, 6) — same as the MCP
    expect(recordedUsage.generationId).toBe("gen-abc");
  });

  it("surfaces a clear error on a non-200 OpenRouter response", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      openRouterResponse({ error: { message: "model is overloaded" } }, 429)
    );

    const ctx = mockContext({ prompt: "x", model: DEFAULT_IMAGE_MODEL });
    await expect(ImageGenerationNode.run(ctx)).rejects.toThrow(/429.*model is overloaded/);
    expect(recordedUsage).toBeNull(); // no billing on failure
  });

  it("throws when the response carries no image", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      openRouterResponse({ id: "g", choices: [{ message: { content: [{ type: "text", text: "nope" }] } }] })
    );

    const ctx = mockContext({ prompt: "x", model: DEFAULT_IMAGE_MODEL });
    await expect(ImageGenerationNode.run(ctx)).rejects.toThrow(/no devolvió ninguna imagen/);
  });

  it("fails fast when the bucket does not exist (no generation spent)", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(openRouterResponse({ id: "x", choices: [] }));
    getBucketImpl = async () => {
      throw Object.assign(new Error("not found"), { statusCode: 404 });
    };

    const ctx = mockContext({ prompt: "x", model: DEFAULT_IMAGE_MODEL, bucket: "does-not-exist" });
    await expect(ImageGenerationNode.run(ctx)).rejects.toThrow(/no existe/);
    expect(fetchSpy).not.toHaveBeenCalled(); // validated before hitting OpenRouter
    expect(recordedUsage).toBeNull(); // and no credits charged
  });

  it("resolves the bucket by id or slug and returns the canonical name + id", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      openRouterResponse({
        id: "gen-z",
        choices: [{ message: { images: [{ image_url: { url: TINY_PNG_DATA_URL } }] } }],
        usage: { cost: 0.04 },
      })
    );
    // User passes the bucket UUID; getBucket returns the canonical slug "assets".
    getBucketImpl = async () => ({ id: "bucket-uuid-9", name: "assets", public: true });

    const ctx = mockContext({ prompt: "x", model: DEFAULT_IMAGE_MODEL, bucket: "bucket-uuid-9" });
    const result = await ImageGenerationNode.run(ctx);
    expect(result.bucket).toBe("assets");
    expect(result.bucket_id).toBe("bucket-uuid-9");
  });

  it("falls back to the reference cost when the provider omits usage cost", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      openRouterResponse({
        id: "gen-no-cost",
        choices: [{ message: { images: [{ image_url: { url: TINY_PNG_DATA_URL } }] } }],
        // no usage.cost → fetchOpenRouterGenerationCostUsd (mocked → 0) → reference cost
      })
    );
    const ctx = mockContext({ prompt: "x" }); // default model flux.2-pro, size medium
    await ImageGenerationNode.run(ctx);
    expect(recordedUsage.openrouterCostUsd).toBe(0.045); // reference cost for flux.2-pro
    expect(recordedUsage.creditsOverride).toBeCloseTo(0.346154, 6);
  });
});
