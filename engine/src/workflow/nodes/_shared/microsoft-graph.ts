/**
 * Shared Microsoft Graph transport for Microsoft 365 nodes (Outlook, Excel…).
 *
 * Every Graph node talks to the same host with the same auth and the same error
 * envelope, so the spec is built here once and each node supplies its display
 * name and its own paths.
 */
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

export const GRAPH_AUTH_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export const GRAPH_TOKEN_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";

/** Scopes every Graph credential needs for sign-in and refresh tokens. */
export const GRAPH_BASE_SCOPES = ["openid", "offline_access", "User.Read"];

/**
 * Graph reports failures as { error: { code, message } }. Surfacing `code` is
 * what makes the difference between "400 Bad Request" and
 * "ErrorInvalidRecipients", so it is kept in the message.
 */
export function graphErrorMessage(service: string, status: number, body: any): string {
  const err = body?.error;
  const code = err?.code ? ` [${err.code}]` : "";
  const detail =
    err?.message ||
    (typeof body === "string" ? body.slice(0, 300) : null) ||
    (body ? JSON.stringify(body) : "");
  return `${service} API error (${status})${code}${detail ? `: ${detail}` : ""}`;
}

export function buildGraphSpec(service: string): ConnectorSpec {
  return {
    name: service,
    baseUrl: "https://graph.microsoft.com/v1.0",
    auth: { type: "bearer", field: "token" },
    defaultHeaders: { "Content-Type": "application/json" },
    isError: (res) => (res.ok ? null : graphErrorMessage(service, res.status, res.body)),
    // Graph answers 202/204 with no body on sends, moves and deletes.
    mapResponse: (body, res) => (res.status === 204 || res.status === 202 || body === null ? { ok: true } : body),
  };
}

/**
 * Resolves the mailbox/drive prefix. OAuth2 delegated access uses `/me`;
 * pointing at another mailbox (shared or app-only) uses `/users/{upn}`.
 */
export function graphPrincipalPath(credentials: Record<string, any>, override?: string): string {
  const upn = override || credentials?.userPrincipalName;
  return upn ? `/users/${encodeURIComponent(upn)}` : "/me";
}

export function getGraphAccessToken(credentials: Record<string, any>): string {
  const token = credentials?.access_token || credentials?.accessToken;
  if (!token) {
    throw new Error(
      "Microsoft access token is required. Please reconnect your Microsoft account.",
    );
  }
  return token;
}

export async function graphApi(
  spec: ConnectorSpec,
  token: string,
  method: string,
  path: string,
  body?: any,
  query?: Record<string, any>,
  headers?: Record<string, string>,
): Promise<any> {
  return callConnector(spec, { method, path, body, query, headers }, { token });
}

/** "a@b.com, c@d.com" or ["a@b.com"] → Graph's recipient array shape. */
export function toRecipients(value: any): { emailAddress: { address: string } }[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const out = raw
    .map((v) => String(v).trim())
    .filter(Boolean)
    .map((address) => ({ emailAddress: { address } }));
  return out.length ? out : undefined;
}
