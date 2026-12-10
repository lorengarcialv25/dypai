/**
 * Helpers for bridging better-auth OAuth cookie sessions to SDK hash callbacks.
 */

const SESSION_COOKIE_NAMES = [
  "better-auth.session_token",
  "__Secure-better-auth.session_token",
];

export function extractSessionTokenFromSetCookie(setCookieHeader: string | null | undefined): string | null {
  if (!setCookieHeader) return null;

  for (const name of SESSION_COOKIE_NAMES) {
    const pattern = new RegExp(`(?:^|,\\s*)${name.replace(".", "\\.")}=([^;]+)`);
    const match = setCookieHeader.match(pattern);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1].trim());
      } catch {
        return match[1].trim();
      }
    }
  }

  return null;
}

export function extractSessionTokenFromResponseHeaders(headers: Headers): string | null {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === "function") {
    for (const cookie of getSetCookie.call(headers)) {
      const token = extractSessionTokenFromSetCookie(cookie);
      if (token) return token;
    }
  }

  return extractSessionTokenFromSetCookie(headers.get("set-cookie"));
}

export function appendOAuthSessionHash(
  location: string,
  sessionToken: string,
  expiresInSeconds: number
): string {
  const url = new URL(location);
  const params = new URLSearchParams({
    access_token: sessionToken,
    type: "oauth",
    expires_in: String(expiresInSeconds),
  });
  url.hash = params.toString();
  return url.toString();
}

// Preferred over appendOAuthSessionHash: puts only a single-use exchange CODE
// in the fragment (not the session token), so the token never touches the URL.
export function appendOAuthCodeHash(
  location: string,
  code: string,
  expiresInSeconds: number
): string {
  const url = new URL(location);
  const params = new URLSearchParams({
    code,
    type: "oauth",
    expires_in: String(expiresInSeconds),
  });
  url.hash = params.toString();
  return url.toString();
}

export function appendOAuthErrorHash(
  location: string,
  error: string,
  errorCode: string,
  errorDescription: string
): string {
  const url = new URL(location);
  const params = new URLSearchParams({
    error,
    error_code: errorCode,
    error_description: errorDescription,
  });
  url.hash = params.toString();
  return url.toString();
}

export function isRelayRedirectUri(redirectUri: string, relayBaseUrl: string): boolean {
  if (!redirectUri || !relayBaseUrl) return false;
  try {
    const redirect = new URL(redirectUri);
    const relay = new URL(relayBaseUrl.replace(/\/$/, "") + "/");
    const relayPath = relay.pathname.replace(/\/$/, "") || "/";
    const redirectPath = redirect.pathname.replace(/\/$/, "") || "/";
    return redirect.origin === relay.origin && redirectPath.startsWith(relayPath);
  } catch {
    return false;
  }
}

export function appendProjectToAuthorizationState(
  authUrl: string,
  projectId: string,
  relayBaseUrl: string
): string {
  const url = new URL(authUrl);
  const redirectUri = url.searchParams.get("redirect_uri");
  if (!redirectUri || !isRelayRedirectUri(redirectUri, relayBaseUrl)) {
    return authUrl;
  }

  const state = url.searchParams.get("state");
  if (!state) return authUrl;

  url.searchParams.set("state", `${state}.${projectId}`);
  return url.toString();
}
