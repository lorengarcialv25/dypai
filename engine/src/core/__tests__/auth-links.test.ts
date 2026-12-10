import { describe, expect, test } from "bun:test";
import {
  buildActionLinkUrl,
  isStudioPreviewAuthRedirect,
  resolveAuthRedirectUrl,
} from "../auth-links";
import type { ProjectConfig } from "../project-config";
import { validateSignupLinkState, type SignupLinkRow } from "../signup-links";

const baseConfig = {
  auth_redirect_url: "https://myapp.example.com",
  engine_base_url: "https://engine.example.com",
} as ProjectConfig;

describe("auth-links", () => {
  test("resolveAuthRedirectUrl appends set-password when base has no path", () => {
    const url = resolveAuthRedirectUrl(baseConfig, undefined, "/set-password");
    expect(url).toBe("https://myapp.example.com/set-password");
  });

  test("resolveAuthRedirectUrl keeps explicit path", () => {
    const url = resolveAuthRedirectUrl(
      baseConfig,
      "https://myapp.example.com/onboarding",
      "/set-password"
    );
    expect(url).toBe("https://myapp.example.com/onboarding");
  });

  test("resolveAuthRedirectUrl falls back to frontend_slug when auth_redirect_url empty", () => {
    const url = resolveAuthRedirectUrl(
      {
        auth_redirect_url: "",
        frontend_slug: "fitcoach",
        engine_base_url: "https://engine.example.com",
      } as ProjectConfig,
      undefined,
      "/set-password",
    );
    expect(url).toBe("https://fitcoach.dypai.app/set-password");
  });

  test("isStudioPreviewAuthRedirect matches Studio preview hosts only", () => {
    expect(
      isStudioPreviewAuthRedirect(
        "https://dev-0a0a0a0a1b1b4c2c8d3d4e4e4e4e4e4e.dypai.app/reset-password?token=x"
      )
    ).toBe(true);
    expect(isStudioPreviewAuthRedirect("https://dev-session.dypai.dev/reset-password")).toBe(true);
    expect(isStudioPreviewAuthRedirect("http://localhost:4173/reset-password")).toBe(true);
    expect(isStudioPreviewAuthRedirect("https://acme-shop.dypai.app/reset-password")).toBe(false);
    expect(isStudioPreviewAuthRedirect("https://0a0a0a0a-1b1b-4c2c-8d3d-4e4e4e4e4e4e.dypai.dev")).toBe(false);
  });

  test("resolveAuthRedirectUrl rewrites Studio preview redirects to the public app", () => {
    const url = resolveAuthRedirectUrl(
      {
        auth_redirect_url: "https://acme-shop.dypai.app",
        frontend_slug: "acme-shop",
        engine_base_url: "https://engine.example.com",
      } as ProjectConfig,
      "https://dev-0a0a0a0a1b1b4c2c8d3d4e4e4e4e4e4e.dypai.app/reset-password?pt=preview",
      "/reset-password"
    );
    expect(url).toBe("https://acme-shop.dypai.app/reset-password");
  });

  test("resolveAuthRedirectUrl keeps a published dypai.app redirect", () => {
    const url = resolveAuthRedirectUrl(
      {
        auth_redirect_url: "https://acme-shop.dypai.app",
        engine_base_url: "https://engine.example.com",
      } as ProjectConfig,
      "https://acme-shop.dypai.app/reset-password",
      "/set-password"
    );
    expect(url).toBe("https://acme-shop.dypai.app/reset-password");
  });

  test("resolveAuthRedirectUrl prefers custom domain over frontend_slug", () => {
    const url = resolveAuthRedirectUrl(
      {
        auth_redirect_url: "",
        frontend_slug: "fitcoach",
        custom_domains: ["www.coach.com", "coach.com"],
        engine_base_url: "https://engine.example.com",
      } as ProjectConfig,
      undefined,
      "/login",
    );
    expect(url).toBe("https://coach.com/login");
  });

  test("buildActionLinkUrl sets invite token params", () => {
    const link = buildActionLinkUrl(
      "https://myapp.example.com/set-password",
      "abc123",
      "invite"
    );
    expect(link).toBe("https://myapp.example.com/set-password?token=abc123&type=invite");
  });

  test("buildActionLinkUrl sets signup_link params", () => {
    const link = buildActionLinkUrl("https://myapp.example.com/", "tok456", "signup_link");
    expect(link).toBe("https://myapp.example.com/?signup_token=tok456&type=signup_link");
  });
});

describe("validateSignupLinkState", () => {
  const baseLink: SignupLinkRow = {
    id: "11111111-1111-1111-1111-111111111111",
    token: "token",
    role: "viewer",
    max_uses: 5,
    used_count: 0,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    redirect_to: null,
    user_metadata: {},
    created_at: new Date().toISOString(),
    revoked_at: null,
  };

  test("accepts active link", () => {
    expect(validateSignupLinkState(baseLink)).toEqual({ valid: true, link: baseLink });
  });

  test("rejects revoked link", () => {
    const result = validateSignupLinkState({
      ...baseLink,
      revoked_at: new Date().toISOString(),
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("LINK_REVOKED");
  });

  test("rejects expired link", () => {
    const result = validateSignupLinkState({
      ...baseLink,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("LINK_EXPIRED");
  });

  test("rejects exhausted link", () => {
    const result = validateSignupLinkState({
      ...baseLink,
      max_uses: 1,
      used_count: 1,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("LINK_EXHAUSTED");
  });
});
