import { describe, expect, it } from "bun:test";
import { aiBillingOriginStorage } from "../../../core/ai-billing-origin";
import { isVerticalAIProject } from "../../../core/vertical-ai-runtime";
import { managedAIFunding, enforceManagedAIFundingPolicy, type ManagedAIPolicy } from "../ai/managed";

const policy: ManagedAIPolicy = {
  enabled: true, organizationId: "org", projectId: "enrolled-project", subscriptionPlan: "micro",
  monthlyIncludedUsd: 0, monthlyHardLimitUsd: 0, markupRate: 0, rateLimitRpm: 10,
  maxOutputTokens: 1024, allowedModels: [], aliases: {}, allowedServerTools: [],
  verticalSlug: "dytrainer", draftMode: false,
};

describe("MCP tests always use the creator's DYPAI wallet", () => {
  it.each(["mcp", "debug"] as const)("%s cannot use either vertical exemption in live or draft", origin => {
    const before = process.env.VERTICAL_AI_PROJECTS;
    process.env.VERTICAL_AI_PROJECTS = policy.projectId;
    try {
      expect(isVerticalAIProject(policy)).toBe(true);
      expect(managedAIFunding(policy)).toBe("vertical_included");
      aiBillingOriginStorage.run(origin, () => {
        for (const draftMode of [false, true]) {
          const p = { ...policy, draftMode };
          expect(isVerticalAIProject(p)).toBe(false);
          expect(managedAIFunding(p, { mode: "exempt" })).toBe("creator_wallet");
          expect(managedAIFunding(p, { mode: "charge" })).toBe("creator_wallet");
        }
        expect(managedAIFunding({ ...policy, projectId: "legacy-exempt" }, { mode: "exempt" }))
          .toBe("creator_wallet");
      });
      expect(isVerticalAIProject(policy)).toBe(true);
      expect(managedAIFunding(policy)).toBe("vertical_included");
    } finally {
      if (before === undefined) delete process.env.VERTICAL_AI_PROJECTS;
      else process.env.VERTICAL_AI_PROJECTS = before;
    }
  });

  it("checks the creator balance before dispatch even with a cached included-funding hint", async () => {
    const checks: string[] = [];
    await expect(aiBillingOriginStorage.run("mcp", () => enforceManagedAIFundingPolicy(policy, {
      funding: "vertical_included",
      deps: {
        enforceCreditBalance: async () => { checks.push("creator"); throw new Error("credits exhausted"); },
        getCreditBalance: async () => { throw new Error("unexpected estimate"); },
        enforceVerticalCap: async () => { checks.push("vertical"); },
      },
    }))).rejects.toThrow("credits exhausted");
    expect(checks).toEqual(["creator"]);
  });

  it("uses creator estimates for image and transcription calls initiated by MCP", async () => {
    const checks: string[] = [];
    const funding = await aiBillingOriginStorage.run("mcp", () => enforceManagedAIFundingPolicy(policy, {
      estimatedCredits: 2,
      deps: {
        enforceCreditBalance: async () => { checks.push("creator"); },
        getCreditBalance: async () => { checks.push("estimate"); return 10; },
        enforceVerticalCap: async () => { checks.push("vertical"); },
      },
    }));
    expect(funding).toBe("creator_wallet");
    expect(checks).toEqual(["creator", "estimate"]);
  });
});
