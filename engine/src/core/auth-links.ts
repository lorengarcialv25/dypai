/**
 * auth-links.ts — Generate invite/recovery action links without sending email.
 */

import { randomBytes } from "node:crypto";
import { sql } from "./db";
import { getSettings } from "./config";
import type { ProjectConfig } from "./project-config";
import { appOriginFromSlug } from "./app-public-url";

const settings = getSettings();

export type AuthLinkType = "invite" | "recovery";

const DEFAULT_EXPIRES: Record<AuthLinkType, number> = {
  invite: 7 * 24 * 60 * 60,
  recovery: 60 * 60,
};

export function generateSecureToken(): string {
  return randomBytes(32).toString("hex");
}

function resolveAppPublicOrigin(config: ProjectConfig): string {
  const configured = (config.auth_redirect_url || "").trim();
  if (configured) return configured;
  const custom = (config.custom_domains || [])
    .map((d) => String(d || "").trim().toLowerCase())
    .find((d) => d && !d.startsWith("www."));
  if (custom) return custom.includes("://") ? custom : `https://${custom}`;
  const slug = (config.frontend_slug || "").trim().toLowerCase();
  if (slug) return appOriginFromSlug(slug);
  return (config.engine_base_url || settings.ENGINE_BASE_URL || "").trim();
}

/**
 * Studio preview hosts (`dev-*.dypai.app` / `dev-*.dypai.dev`) and localhost.
 * The SDK sends window.location as redirectTo, so a reset requested from the
 * Studio iframe would otherwise email a gated preview URL.
 */
export function isStudioPreviewAuthRedirect(value: string): boolean {
  const raw = (value || "").trim();
  if (!raw) return false;
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1") return true;
    return (
      host.startsWith("dev-") &&
      (host.endsWith(".dypai.app") || host.endsWith(".dypai.dev"))
    );
  } catch {
    return false;
  }
}

function pathFromRedirect(value: string): string | undefined {
  try {
    const parsed = new URL(value.includes("://") ? value : `https://${value}`);
    if (parsed.pathname && parsed.pathname !== "/") return parsed.pathname;
  } catch {
    // Ignore unparseable redirects and keep the caller path.
  }
  return undefined;
}

export function resolveAuthRedirectUrl(
  config: ProjectConfig,
  explicit?: string,
  path = "/set-password"
): string {
  const trimmed = explicit?.trim() || "";
  const discardPreview = Boolean(trimmed && isStudioPreviewAuthRedirect(trimmed));
  const effectivePath = (discardPreview ? pathFromRedirect(trimmed) : undefined) || path;
  const base = ((discardPreview ? "" : trimmed) || resolveAppPublicOrigin(config)).trim();
  if (!base) {
    throw new Error("No auth redirect URL configured. Set auth_redirect_url or pass redirect_to.");
  }

  try {
    const parsed = new URL(base.includes("://") ? base : `https://${base}`);
    if (parsed.pathname === "" || parsed.pathname === "/") {
      parsed.pathname = effectivePath;
    }
    return parsed.toString();
  } catch {
    return new URL(effectivePath, base).toString();
  }
}

export function buildActionLinkUrl(
  callbackUrl: string,
  token: string,
  type: AuthLinkType | "signup_link"
): string {
  const publicUrl = new URL(callbackUrl);
  if (type === "signup_link") {
    publicUrl.searchParams.set("signup_token", token);
    publicUrl.searchParams.set("type", "signup_link");
  } else {
    publicUrl.searchParams.set("token", token);
    publicUrl.searchParams.set("type", type);
  }
  return publicUrl.toString();
}

export async function createPasswordResetVerification(
  userId: string,
  expiresInSeconds: number
): Promise<{ token: string; expiresAt: Date }> {
  const token = generateSecureToken();
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
  const verificationId = crypto.randomUUID();

  await sql`
    INSERT INTO auth.verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
    VALUES (
      ${verificationId},
      ${`reset-password:${token}`},
      ${userId},
      ${expiresAt.toISOString()},
      NOW(),
      NOW()
    )
  `;

  return { token, expiresAt };
}

export async function findUserIdByEmail(email: string): Promise<string | null> {
  const normalized = email.toLowerCase().trim();
  const rows = await sql`
    SELECT id FROM auth."user" WHERE lower(email) = lower(${normalized}) LIMIT 1
  `;
  return rows[0]?.id || null;
}

export async function ensureInviteUser(
  email: string,
  role?: string
): Promise<{ userId: string; created: boolean }> {
  const normalized = email.toLowerCase().trim();
  const existingId = await findUserIdByEmail(normalized);
  if (existingId) {
    return { userId: existingId, created: false };
  }

  const resolvedRole = role || "authenticated";
  const roleRows = await sql`
    SELECT name FROM system.roles WHERE name = ${resolvedRole} LIMIT 1
  `;
  if (!roleRows[0]) {
    throw new Error(`Rol '${resolvedRole}' no existe en system.roles`);
  }

  const userId = crypto.randomUUID();
  const name = normalized.split("@")[0];

  await sql`
    INSERT INTO auth."user" (
      id, name, email, "emailVerified", role, metadata, "createdAt", "updatedAt"
    )
    VALUES (
      ${userId}, ${name}, ${normalized}, false, ${resolvedRole},
      ${JSON.stringify({})}, NOW(), NOW()
    )
  `;

  return { userId, created: true };
}

export async function generateAuthActionLink(
  config: ProjectConfig,
  params: {
    email: string;
    type?: AuthLinkType;
    redirectTo?: string;
    expiresIn?: number;
    role?: string;
  }
): Promise<{
  action_link: string;
  email: string;
  user_id: string;
  expires_at: string;
  type: AuthLinkType;
}> {
  const type = params.type || "invite";
  const expiresIn = params.expiresIn ?? DEFAULT_EXPIRES[type];

  if (type === "invite") {
    const { userId } = await ensureInviteUser(params.email, params.role);
    const { token, expiresAt } = await createPasswordResetVerification(userId, expiresIn);
    const callbackUrl = resolveAuthRedirectUrl(config, params.redirectTo, "/set-password");
    const actionLink = buildActionLinkUrl(callbackUrl, token, "invite");

    return {
      action_link: actionLink,
      email: params.email.toLowerCase().trim(),
      user_id: userId,
      expires_at: expiresAt.toISOString(),
      type,
    };
  }

  const userId = await findUserIdByEmail(params.email);
  if (!userId) {
    throw new Error(`No existe un usuario con email '${params.email}'`);
  }

  const { token, expiresAt } = await createPasswordResetVerification(userId, expiresIn);
  const callbackUrl = resolveAuthRedirectUrl(config, params.redirectTo, "/reset-password");
  const actionLink = buildActionLinkUrl(callbackUrl, token, "recovery");

  return {
    action_link: actionLink,
    email: params.email.toLowerCase().trim(),
    user_id: userId,
    expires_at: expiresAt.toISOString(),
    type,
  };
}
