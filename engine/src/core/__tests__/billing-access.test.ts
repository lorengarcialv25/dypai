import { describe, expect, it } from "bun:test";
import {
  isProjectBillingSoftLocked,
  isSoftLockExemptRequest,
} from "../billing-access";
import { billingAccessMiddleware } from "../../middleware/billing-access";

describe("soft billing access", () => {
  it("soft-locks expired vertical trials, but not healthy or non-vertical projects", () => {
    expect(isProjectBillingSoftLocked({ billing_state: "trial_expired", vertical_slug: "dytrainer" })).toBe(true);
    expect(isProjectBillingSoftLocked({ billing_state: "active", vertical_slug: "dytrainer" })).toBe(false);
    expect(isProjectBillingSoftLocked({ billing_state: "trial_expired", vertical_slug: null })).toBe(false);
  });

  it("keeps only auth, platform status/handoff, health and branding online", () => {
    const allowed: Array<[string, string]> = [
      ["/api/v0/auth/get-session", "GET"],
      ["/api/v0/auth/sign-in/email", "POST"],
      ["/api/v0/auth/callback/google", "GET"],
      ["/api/v0/auth/two-factor/verify-totp", "POST"],
      ["/api/v0/_platform/status", "GET"],
      ["/api/v0/_platform/handoff", "POST"],
      ["/api/v0/get-app-settings", "GET"],
      ["/api/health", "GET"],
      ["/api/v0/list-clients", "OPTIONS"],
    ];
    for (const [path, method] of allowed) {
      expect(isSoftLockExemptRequest(path, method)).toBe(true);
    }

    const blocked: Array<[string, string]> = [
      ["/api/v0/list-clients", "GET"],
      ["/api/v0/save-client", "POST"],
      ["/api/v0/get-app-settings", "POST"],
      ["/api/v0/auth/sign-up/email", "POST"],
      ["/api/v0/auth/sign-injected", "POST"],
      ["/api/v0/_platform-private", "GET"],
      ["/api/v0/auth/organization/invite-member", "POST"],
      ["/api/v0/chats", "GET"],
      ["/api/v0/admin/db/query", "POST"],
    ];
    for (const [path, method] of blocked) {
      expect(isSoftLockExemptRequest(path, method)).toBe(false);
    }
  });

  it("returns the authoritative 402 response before a business handler runs", async () => {
    let handlerRan = false;
    const context = {
      req: { path: "/api/v0/list-clients", method: "GET" },
      get: () => ({
        projectId: "project-1",
        draftMode: false,
        config: { billing_state: "trial_expired", vertical_slug: "dytrainer" },
      }),
      json: (body: unknown, status: number) => Response.json(body, { status }),
    };

    const response = await billingAccessMiddleware(
      context as any,
      (async () => { handlerRan = true; }) as any,
    );

    expect(handlerRan).toBe(false);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({
      error: "Esta aplicación está temporalmente pausada.",
      code: "APP_BILLING_PAUSED",
      billing_state: "trial_expired",
    });
  });
});
