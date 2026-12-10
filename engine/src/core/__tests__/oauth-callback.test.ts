import { describe, expect, test } from "bun:test";
import {
  appendOAuthSessionHash,
  appendOAuthErrorHash,
  extractSessionTokenFromSetCookie,
  extractSessionTokenFromResponseHeaders,
} from "../oauth-callback";

describe("oauth-callback helpers", () => {
  test("extractSessionTokenFromSetCookie reads better-auth cookie", () => {
    const header =
      "better-auth.session_token=abc123%2Btoken; Path=/; HttpOnly; SameSite=Lax";
    expect(extractSessionTokenFromSetCookie(header)).toBe("abc123+token");
  });

  test("extractSessionTokenFromSetCookie reads secure cookie name", () => {
    const header =
      "__Secure-better-auth.session_token=secure-token; Path=/; Secure; HttpOnly";
    expect(extractSessionTokenFromSetCookie(header)).toBe("secure-token");
  });

  test("extractSessionTokenFromResponseHeaders uses getSetCookie when available", () => {
    const headers = new Headers();
    (headers as Headers & { getSetCookie: () => string[] }).getSetCookie = () => [
      "better-auth.session_token=from-array; Path=/",
    ];
    expect(extractSessionTokenFromResponseHeaders(headers)).toBe("from-array");
  });

  test("appendOAuthSessionHash adds hash params", () => {
    const result = appendOAuthSessionHash(
      "https://app.example.com/dashboard",
      "session-token-123",
      3600
    );
    const url = new URL(result);
    expect(url.pathname).toBe("/dashboard");
    expect(url.hash).toContain("access_token=session-token-123");
    expect(url.hash).toContain("type=oauth");
    expect(url.hash).toContain("expires_in=3600");
  });

  test("appendOAuthErrorHash adds error hash params for SDK AUTH_ERROR", () => {
    const result = appendOAuthErrorHash(
      "https://app.example.com/auth/callback",
      "access_denied",
      "signup_disabled",
      "Public signup is disabled",
    );
    const url = new URL(result);
    expect(url.pathname).toBe("/auth/callback");
    expect(url.hash).toContain("error=access_denied");
    expect(url.hash).toContain("error_code=signup_disabled");
    expect(url.hash).toContain("error_description=Public+signup+is+disabled");
  });
});
