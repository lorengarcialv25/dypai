import { describe, expect, it } from "bun:test";
import { AICreditError, isAICreditFailureCode } from "../../../core/ai-credit-error";
import {
  enforceManagedAIFundingPolicy,
  type ManagedAIFundingDependencies,
  type ManagedAIPolicy,
} from "../ai/managed";

function policy(overrides: Partial<ManagedAIPolicy> = {}): ManagedAIPolicy {
  return {
    enabled: true,
    organizationId: "11111111-1111-1111-1111-111111111111",
    projectId: "22222222-2222-2222-2222-222222222222",
    subscriptionPlan: "micro",
    monthlyIncludedUsd: 0,
    monthlyHardLimitUsd: 0,
    markupRate: 0,
    rateLimitRpm: 10,
    maxOutputTokens: 1024,
    allowedModels: ["openai/gpt-5-nano"],
    aliases: {},
    allowedServerTools: [],
    verticalSlug: "dytrainer",
    draftMode: false,
    ...overrides,
  };
}

function dependencies(
  calls: string[],
  overrides: Partial<ManagedAIFundingDependencies> = {},
): ManagedAIFundingDependencies {
  return {
    enforceCreditBalance: async () => { calls.push("credit_balance"); },
    getCreditBalance: async () => { calls.push("estimated_balance"); return 100; },
    enforceVerticalCap: async () => { calls.push("vertical_cap"); },
    ...overrides,
  };
}

describe("enforceManagedAIFundingPolicy", () => {
  it("lets published vertical runtime run with a zero creator balance", async () => {
    const calls: string[] = [];
    const funding = await enforceManagedAIFundingPolicy(policy(), {
      funding: "vertical_included",
      estimatedCredits: 50,
      deps: dependencies(calls, {
        enforceCreditBalance: async () => {
          throw new Error("the creator wallet must not be touched");
        },
        getCreditBalance: async () => {
          throw new Error("the estimated wallet preflight must not run");
        },
      }),
    });

    expect(funding).toBe("vertical_included");
    expect(calls).toEqual(["vertical_cap"]);
  });

  it("keeps the creator wallet gate for ordinary apps and drafts", async () => {
    const calls: string[] = [];
    await expect(enforceManagedAIFundingPolicy(policy({ draftMode: true }), {
      funding: "creator_wallet",
      deps: dependencies(calls, {
        enforceCreditBalance: async () => {
          calls.push("credit_balance");
          throw new AICreditError("AI_CREDITS_EXHAUSTED", "No hay AI Credits disponibles");
        },
      }),
    })).rejects.toThrow("No hay AI Credits disponibles");
    expect(calls).toEqual(["credit_balance"]);
  });

  it("checks estimated image cost only for creator-funded calls", async () => {
    const calls: string[] = [];
    await expect(enforceManagedAIFundingPolicy(policy({ verticalSlug: null }), {
      funding: "creator_wallet",
      estimatedCredits: 2,
      estimatedCreditPurpose: "generar la imagen",
      deps: dependencies(calls, {
        getCreditBalance: async () => { calls.push("estimated_balance"); return 1; },
      }),
    })).rejects.toThrow("Saldo de AI Credits insuficiente para generar la imagen");
    expect(calls).toEqual(["credit_balance", "estimated_balance"]);
  });

  it.each(["lite", "nano", "micro", "pro"])("uses the organization wallet despite the legacy %s project cap", async (subscriptionPlan) => {
    const calls: string[] = [];
    const funding = await enforceManagedAIFundingPolicy(policy({
      verticalSlug: null,
      subscriptionPlan,
      monthlyHardLimitUsd: 2,
    }), {
      funding: "creator_wallet",
      estimatedCredits: 1,
      deps: {
        ...dependencies(calls, {
          getCreditBalance: async () => { calls.push("estimated_balance"); return 123.85; },
        }),
        // Regression fixture: the old gate queried total organization spend
        // (4.396 USD from other apps) against Stock Pro's 2 USD project cap.
        getGrossUsage: async () => { calls.push("gross_usage"); return 4.396; },
      } as ManagedAIFundingDependencies,
    });
    expect(funding).toBe("creator_wallet");
    expect(calls).toEqual(["credit_balance", "estimated_balance"]);
  });

  it("keeps zero-wallet organizations blocked even when another organization has credit", async () => {
    const funded = policy({ verticalSlug: null });
    const exhausted = policy({
      verticalSlug: null,
      organizationId: "33333333-3333-3333-3333-333333333333",
    });
    const balances = new Map([[funded.organizationId, 123.85], [exhausted.organizationId, 0]]);
    const calls: string[] = [];
    const deps = dependencies(calls, {
      enforceCreditBalance: async (p) => {
        if ((balances.get(p.organizationId) ?? 0) <= 0) {
          throw new AICreditError("AI_CREDITS_EXHAUSTED", "No hay AI Credits disponibles");
        }
      },
    });
    await expect(enforceManagedAIFundingPolicy(funded, { funding: "creator_wallet", deps })).resolves.toBe("creator_wallet");
    await expect(enforceManagedAIFundingPolicy(exhausted, { funding: "creator_wallet", deps })).rejects.toMatchObject({ code: "AI_CREDITS_EXHAUSTED" });
  });

  it("returns a typed credit failure when an image or audio quote exceeds the organization wallet", async () => {
    const calls: string[] = [];
    const error = await enforceManagedAIFundingPolicy(policy({ verticalSlug: null }), {
      funding: "creator_wallet",
      estimatedCredits: 101,
      deps: dependencies(calls),
    }).catch((e) => e);
    expect(error).toBeInstanceOf(AICreditError);
    expect(error.code).toBe("AI_CREDITS_INSUFFICIENT");
    expect(isAICreditFailureCode(error.code)).toBe(true);
    expect(isAICreditFailureCode("DB_STATEMENT_TIMEOUT")).toBe(false);
  });

  it("keeps the vertical safety cap as the only funding gate", async () => {
    const calls: string[] = [];
    await expect(enforceManagedAIFundingPolicy(policy(), {
      funding: "vertical_included",
      deps: dependencies(calls, {
        enforceVerticalCap: async () => {
          calls.push("vertical_cap");
          throw new Error("Límite mensual de seguridad de IA alcanzado");
        },
      }),
    })).rejects.toThrow("Límite mensual de seguridad de IA alcanzado");
    expect(calls).toEqual(["vertical_cap"]);
  });
});
