import { describe, expect, it } from "bun:test";
import {
  calculateManagedAICredits,
  isManagedAIModelAvailabilityError,
  managedAIProviderOptions,
  managedAIModelAvailabilityError,
  parseModelReasoningEfforts,
  resolveManagedAIIdempotencyKey,
  resolveManagedModel,
} from "../ai/managed";

describe("Managed AI credit pricing", () => {
  const pricing = {
    publicCreditUsd: 0.15,
    targetProviderCostUsd: 0.08,
    roundingIncrement: 0.01,
    minimumChargeCredits: 0.01,
  };

  it("converts OpenRouter provider cost to AI Credits using Studio pricing", () => {
    expect(calculateManagedAICredits(0.4, pricing)).toBe(5);
  });

  it("rounds up to the configured credit increment", () => {
    expect(calculateManagedAICredits(0.081, pricing)).toBe(1.02);
  });

  it("applies the minimum charge for tiny positive costs", () => {
    expect(calculateManagedAICredits(0.00001, pricing)).toBe(0.01);
  });

  it("does not charge credits for missing provider cost", () => {
    expect(calculateManagedAICredits(0, pricing)).toBe(0);
  });
});

describe("resolveManagedModel (managed model is a platform decision)", () => {
  const policy = {
    allowedModels: ["google/gemini-3.1-flash-lite-preview", "openai/gpt-5-nano", "anthropic/claude-sonnet-5"],
    aliases: {
      cheap: "openai/gpt-5-nano",
      smart: "anthropic/claude-sonnet-5",
    },
  } as any;

  it("keeps an explicit OpenRouter-format model", () => {
    expect(resolveManagedModel("openai/gpt-5-nano", policy)).toBe("openai/gpt-5-nano");
  });

  it("resolves a semantic alias to its target model when allowed", () => {
    expect(resolveManagedModel("cheap", policy)).toBe("openai/gpt-5-nano");
    expect(resolveManagedModel("SMART", policy)).toBe("anthropic/claude-sonnet-5");
  });

  it("falls back to the platform default when alias target is not in the allowlist", () => {
    const restricted = {
      allowedModels: ["google/gemini-3.1-flash-lite-preview"],
      aliases: { smart: "anthropic/claude-sonnet-5" },
    } as any;
    expect(resolveManagedModel("smart", restricted)).toBe("google/gemini-3.1-flash-lite-preview");
  });

  it("falls back to the platform default when the model is unset, unknown alias, or non-OpenRouter", () => {
    expect(policy.allowedModels).toContain(resolveManagedModel("", policy));
    expect(policy.allowedModels).toContain(resolveManagedModel("gpt-4o", policy));
    expect(policy.allowedModels).toContain(resolveManagedModel(undefined, policy));
    expect(policy.allowedModels).toContain(resolveManagedModel("unknown-alias", policy));
  });

  it("uses the first allowed model when the configured default is not in the allowlist", () => {
    const restricted = { allowedModels: ["x-ai/grok-4.1-fast"], aliases: {} } as any;
    expect(resolveManagedModel("", restricted)).toBe("x-ai/grok-4.1-fast");
  });

  it("throws when no managed models are active", () => {
    expect(() => resolveManagedModel("", { allowedModels: [], aliases: {} } as any)).toThrow();
  });
});

describe("Managed AI reasoning policy", () => {
  const gemini = "google/gemini-3.8-flash";
  const aliases = { fast: gemini, balanced: gemini };
  const efforts = `fast@${gemini}=low,balanced@${gemini}=medium,openai/gpt-5.6-luna=high`;

  it("keeps fast and balanced distinct when they resolve to the same model", () => {
    const policy = { allowedModels: [gemini], aliases: { fast: gemini, balanced: gemini } } as any;
    for (const [alias, effort] of [["fast", "low"], [" BALANCED ", "medium"]] as const) {
      const resolved = resolveManagedModel(alias, policy);
      expect(resolved).toBe(gemini);
      expect(managedAIProviderOptions(resolved, efforts, alias, policy.aliases)).toEqual({
        openai: { reasoningEffort: effort },
      });
    }
  });

  it("prioritizes alias+model policy over the model policy", () => {
    expect(managedAIProviderOptions(gemini, `${efforts},${gemini}=high`, "fast", aliases))
      .toEqual({ openai: { reasoningEffort: "low" } });
  });

  it("does not leak alias effort to explicit models, other tiers or unset models", () => {
    for (const requested of [gemini, "cheap", "smart", "unknown", "", undefined]) {
      expect(managedAIProviderOptions(gemini, efforts, requested, aliases)).toBeUndefined();
    }
  });

  it("keeps the effective model policy after alias remapping or allowlist fallback", () => {
    const luna = "openai/gpt-5.6-luna";
    for (const target of [gemini, luna]) {
      const policy = { allowedModels: [luna], aliases: { fast: target } } as any;
      const resolved = resolveManagedModel("fast", policy);
      expect(resolved).toBe(luna);
      expect(managedAIProviderOptions(resolved, efforts, "fast", policy.aliases))
        .toEqual({ openai: { reasoningEffort: "high" } });
    }
    expect(managedAIProviderOptions("x-ai/grok-4.6", efforts, "balanced", aliases)).toBeUndefined();
  });

  it("does not apply stale alias effort when fallback happens to match its old target", () => {
    const remappedAliases: Record<string, string>[] = [{}, { fast: "x-ai/grok-4.5" }];
    for (const aliases of remappedAliases) {
      const policy = { allowedModels: [gemini], aliases } as any;
      const resolved = resolveManagedModel("fast", policy);
      expect(resolved).toBe(gemini);
      expect(managedAIProviderOptions(resolved, efforts, "fast", aliases)).toBeUndefined();
    }
  });

  it("rejects invalid alias effort and retains valid per-model fallback", () => {
    expect(managedAIProviderOptions(gemini, `fast@${gemini}=ultra,${gemini}=medium`, "fast", aliases))
      .toEqual({ openai: { reasoningEffort: "medium" } });
  });

  it("applies high reasoning to GPT-5.6 Luna through AI SDK provider options", () => {
    expect(
      managedAIProviderOptions(
        "openai/gpt-5.6-luna",
        "openai/gpt-5.6-luna=high",
      ),
    ).toEqual({
      openai: {
        reasoningEffort: "high",
      },
    });
  });

  it("does not leak one model's reasoning policy into other aliases", () => {
    expect(
      managedAIProviderOptions(
        "x-ai/grok-4.5",
        "openai/gpt-5.6-luna=high",
      ),
    ).toBeUndefined();
  });

  it("rejects unsupported reasoning effort values", () => {
    expect(
      parseModelReasoningEfforts(
        "openai/gpt-5.6-luna=ultra,x-ai/grok-4.5=medium",
      ),
    ).toEqual({
      "x-ai/grok-4.5": "medium",
    });
  });
});

describe("Managed AI provider error normalization", () => {
  it("detects model availability errors from OpenRouter-style messages", () => {
    expect(isManagedAIModelAvailabilityError(new Error("No endpoints found for model x-ai/old"))).toBe(true);
    expect(isManagedAIModelAvailabilityError(new Error("The model does not exist or you do not have access to it"))).toBe(true);
    expect(isManagedAIModelAvailabilityError(new Error("rate limit exceeded"))).toBe(false);
  });

  it("returns an actionable model catalog message", () => {
    const error = managedAIModelAvailabilityError(
      "x-ai/old",
      new Error("No endpoints found for model x-ai/old"),
    );
    expect(error.message).toContain("list_ai_models");
    expect(error.message).toContain("AI_ALLOWED_MODELS");
    expect(error.message).toContain("x-ai/old");
  });
});

describe("resolveManagedAIIdempotencyKey", () => {
  const policy = {
    organizationId: "org-1",
    projectId: "project-1",
    subscriptionPlan: "starter",
  } as any;

  function usage(overrides: Record<string, any> = {}) {
    return {
      provider: "openrouter",
      model: "openai/gpt-5-nano",
      generationId: "gen-1",
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      openrouterCostUsd: 0.01,
      outputMode: "text",
      ctx: {
        step: { id: "agent" },
        context: {
          currentUser: {
            execution_id: "exec-1",
          },
        },
      },
      ...overrides,
    } as any;
  }

  it("uses execution id, node id, output mode and generation id for stable debits", () => {
    expect(resolveManagedAIIdempotencyKey(policy, usage())).toBe(
      "managed_ai_runtime:project-1:execution:exec-1:agent:text:gen-1",
    );
    expect(resolveManagedAIIdempotencyKey(policy, usage())).toBe(
      resolveManagedAIIdempotencyKey(policy, usage()),
    );
  });

  it("separates different nodes and output modes inside the same execution", () => {
    const agentKey = resolveManagedAIIdempotencyKey(policy, usage());
    const imageKey = resolveManagedAIIdempotencyKey(policy, usage({
      outputMode: "image",
      ctx: {
        step: { id: "generate-image" },
        context: { currentUser: { execution_id: "exec-1" } },
      },
    }));
    expect(imageKey).not.toBe(agentKey);
    expect(imageKey).toBe("managed_ai_runtime:project-1:execution:exec-1:generate-image:image:gen-1");
  });

  it("falls back to generation id when execution id is not present", () => {
    const key = resolveManagedAIIdempotencyKey(policy, usage({
      ctx: {
        step: { id: "stream" },
        context: { currentUser: {} },
      },
    }));
    expect(key).toBe("managed_ai_runtime:project-1:generation:gen-1:stream:text");
  });
});
