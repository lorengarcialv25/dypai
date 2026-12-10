import { describe, expect, test } from "bun:test";
import {
  appendProjectToAuthorizationState,
  isRelayRedirectUri,
} from "../oauth-callback";

const RELAY_BASE = "https://api.dypai.dev/oauth/relay/callback";

describe("managed OAuth helpers", () => {
  test("isRelayRedirectUri matches relay callback URLs", () => {
    expect(
      isRelayRedirectUri(`${RELAY_BASE}/google`, RELAY_BASE)
    ).toBe(true);
    expect(
      isRelayRedirectUri("https://other.example.com/callback", RELAY_BASE)
    ).toBe(false);
  });

  test("appendProjectToAuthorizationState rewrites state for relay redirect", () => {
    const authUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=" +
      encodeURIComponent(`${RELAY_BASE}/google`) +
      "&state=abc123&client_id=test";

    const result = appendProjectToAuthorizationState(
      authUrl,
      "550e8400-e29b-41d4-a716-446655440000",
      RELAY_BASE
    );

    const parsed = new URL(result);
    expect(parsed.searchParams.get("state")).toBe(
      "abc123.550e8400-e29b-41d4-a716-446655440000"
    );
    expect(parsed.searchParams.get("client_id")).toBe("test");
  });

  test("appendProjectToAuthorizationState is no-op for non-relay redirect_uri", () => {
    const authUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=" +
      encodeURIComponent("https://proj.dypai.app/api/v0/auth/callback/google") +
      "&state=abc123";

    const result = appendProjectToAuthorizationState(
      authUrl,
      "550e8400-e29b-41d4-a716-446655440000",
      RELAY_BASE
    );

    expect(result).toBe(authUrl);
  });
});
