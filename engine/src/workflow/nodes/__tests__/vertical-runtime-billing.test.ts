import { describe, expect, it } from "bun:test";
import {
  isVerticalRuntimeExempt,
  managedAIFunding,
  parseVerticalExemptSlugs,
  verticalRuntimeExemptDecision,
} from "../ai/managed";

/**
 * A published vertical app serves the creator's own end users, on an app DYPAI
 * built from a fixed template. Its AI is cost of goods of the vertical, not
 * Studio usage by the creator, so it must not drain their wallet.
 *
 * Everything here is about NOT charging by accident: two independent conditions
 * have to line up, and anything unknown keeps charging, which is the behaviour
 * that already existed.
 */

const policy: any = {
  organizationId: "11111111-1111-1111-1111-111111111111",
  projectId: "22222222-2222-2222-2222-222222222222",
};


function policyWith(slug: string | null): any {
  return {
    organizationId: "org-1",
    projectId: "proj-1",
    verticalSlug: slug,
    draftMode: false,
  };
}

describe("isVerticalRuntimeExempt", () => {
  it("charges by default, so deploying this changes nobody's bill", () => {
    // El default en config es "charge": desplegar esto no mueve el cobro de nadie.
    expect(verticalRuntimeExemptDecision("charge", "dytrainer")).toBe(false);
  });

  it("needs both conditions: the opt-in and an actual vertical", () => {
    expect(verticalRuntimeExemptDecision("exempt", "dytrainer")).toBe(true);
    expect(verticalRuntimeExemptDecision("exempt", null)).toBe(false);
    expect(verticalRuntimeExemptDecision("charge", "dytrainer")).toBe(false);
    expect(verticalRuntimeExemptDecision("charge", null)).toBe(false);
  });

  it("exempts a vertical project once the deployment opts in", () => {
    expect(isVerticalRuntimeExempt(policyWith("dytrainer"), "exempt")).toBe(true);
  });

  it("accepts the canonical and legacy dytrainer slugs", () => {
    expect(isVerticalRuntimeExempt(policyWith("dytrain"), "exempt")).toBe(true);
    expect(isVerticalRuntimeExempt(policyWith("dytrainer"), "exempt")).toBe(true);
  });

  it("fails closed for a vertical not present in the allowlist", () => {
    expect(isVerticalRuntimeExempt(policyWith("otro-vertical"), "exempt")).toBe(false);
  });

  it("charges a Studio draft even when its live vertical runtime is included", () => {
    const draft = { ...policyWith("dytrainer"), draftMode: true };
    expect(isVerticalRuntimeExempt(draft, "exempt")).toBe(false);
    expect(managedAIFunding(draft, {
      mode: "exempt",
      exemptSlugs: ["dytrainer", "dytrain"],
    })).toBe("creator_wallet");
  });

  it("keeps charging an ordinary project even when opted in", () => {
    expect(isVerticalRuntimeExempt(policyWith(null), "exempt")).toBe(false);
  });

  it("keeps charging when the config never resolved a project", () => {
    // Un config ausente deja verticalSlug a null, y null cobra.
    expect(isVerticalRuntimeExempt({ verticalSlug: null } as any, "exempt")).toBe(false);
  });

  it("keeps charging while the deployment has not opted in", () => {
    expect(isVerticalRuntimeExempt(policyWith("dytrainer"), "charge")).toBe(false);
  });

  it("never treats a wildcard as a billing allowlist", () => {
    expect(parseVerticalExemptSlugs("*, dytrainer, DYTRAINER, dytrain")).toEqual([
      "dytrainer",
      "dytrain",
    ]);
  });
});
