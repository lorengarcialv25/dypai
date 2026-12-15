/**
 * auth-service.ts — Multi-tenant auth using better-auth.
 *
 * Pool mode: one betterAuth instance per project, cached in an LRU Map.
 * Dedicated mode: single instance from env vars.
 *
 * JWT plugin generates asymmetric tokens (EdDSA) for API calls.
 * Session tokens (opaque, better-auth managed) for auth operations.
 *
 * @see https://www.better-auth.com/docs/plugins/jwt
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins/two-factor";
import { magicLink } from "better-auth/plugins/magic-link";
import { bearer } from "better-auth/plugins/bearer";
import { organization } from "better-auth/plugins/organization";
import { admin } from "better-auth/plugins/admin";
import { jwt as jwtPlugin } from "better-auth/plugins/jwt";
import { getSettings } from "./config";
import { isPoolMode } from "./project-config";
import {
  requestProjectIdStorage,
  requestConfigStorage,
  sql,
} from "./db";
import { logger } from "./logger";
import type { ProjectConfig } from "./project-config";
import {
  buildActionLinkUrl,
  createPasswordResetVerification,
  ensureInviteUser,
  resolveAuthRedirectUrl,
} from "./auth-links";
import { currentProjectId } from "./current-project";
import { appOriginFromSlug } from "./app-public-url";
import { isSmtpMailTransport, sendSmtpMail, smtpFromHeader } from "./mail-transport";
import {
  appendOAuthSessionHash,
  appendOAuthCodeHash,
  appendOAuthErrorHash,
  appendProjectToAuthorizationState,
  extractSessionTokenFromResponseHeaders,
} from "./oauth-callback";

const settings = getSettings();
export const AUTH_BASE_PATH = "/api/v0/auth";
type BetterAuthInstance = any;

type AuthEmailType = "verification" | "recovery" | "email_change" | "magic_link" | "invite";
type AuthEmailContext = "invite" | "recovery";

export const authEmailContextStorage = new AsyncLocalStorage<AuthEmailContext>();

interface SignupLinkContext {
  linkId: string;
  role: string | null;
  userMetadata: Record<string, unknown>;
}

/** Fields allowed on sign-up/email before better-auth. Consumed fields are stripped from output. */
const SIGNUP_BODY_ALLOWLIST = new Set([
  "email",
  "phone",
  "password",
  "name",
  "metadata",
  "callbackURL",
  "callbackUrl",
  "signup_token",
  "signupToken",
  "requested_role",
]);

const SIGNUP_BODY_CONSUMED_FIELDS = new Set([
  "signup_token",
  "signupToken",
  "requested_role",
]);

function parseSignupMetadataField(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Keep invalid JSON as-is via serializeSignupMetadataField.
    }
  }
  return {};
}

function serializeSignupMetadataField(
  raw: unknown,
  metadataObj: Record<string, unknown>
): string | undefined {
  if (Object.keys(metadataObj).length > 0) {
    return JSON.stringify(metadataObj);
  }
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") return raw;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return JSON.stringify(raw);
  }
  return undefined;
}

function normalizeRequestedSignupRole(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * Strip disallowed top-level signup fields before better-auth sees the body.
 * Consumes signup_token and requested_role (top-level or metadata.requested_role).
 * Fail-open: pure function, never throws.
 */
export function sanitizeSignupRequestBody(reqBody: Record<string, unknown>): {
  body: Record<string, unknown>;
  requestedRole: string | null;
  strippedFields: string[];
} {
  const strippedFields: string[] = [];
  const metadataObj = parseSignupMetadataField(reqBody?.metadata);

  const requestedRole =
    normalizeRequestedSignupRole(reqBody?.requested_role) ??
    normalizeRequestedSignupRole(metadataObj.requested_role);
  delete metadataObj.requested_role;

  const cleanBody: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(reqBody || {})) {
    if (!SIGNUP_BODY_ALLOWLIST.has(key)) {
      strippedFields.push(key);
      continue;
    }
    if (SIGNUP_BODY_CONSUMED_FIELDS.has(key)) {
      continue;
    }
    cleanBody[key] = value;
  }

  const serializedMetadata = serializeSignupMetadataField(reqBody?.metadata, metadataObj);
  if (serializedMetadata !== undefined) {
    cleanBody.metadata = serializedMetadata;
  } else {
    delete cleanBody.metadata;
  }

  return { body: cleanBody, requestedRole, strippedFields };
}

// ─── Email sending for auth flows ────────────────────────────────────────────

const AUTH_CALLBACK_PARAM_KEYS = [
  "callbackURL",
  "callbackUrl",
  "redirectTo",
  "redirect_to",
] as const;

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

function resolveAuthCallbackUrl(config: ProjectConfig, actionUrl: string): string | null {
  const fallback = resolveAppPublicOrigin(config);

  try {
    const parsed = new URL(actionUrl);
    for (const key of AUTH_CALLBACK_PARAM_KEYS) {
      const value = parsed.searchParams.get(key);
      if (!value) continue;

      try {
        const explicit = new URL(value);
        const path =
          explicit.pathname && explicit.pathname !== "/"
            ? explicit.pathname
            : "/reset-password";
        return resolveAuthRedirectUrl(config, value, path);
      } catch {
        if (fallback) {
          return new URL(value, fallback).toString();
        }
      }
    }
  } catch {
    // Ignore malformed Better Auth URLs and fall back below.
  }

  if (!fallback) return null;

  try {
    return new URL(fallback).toString();
  } catch {
    return null;
  }
}

// Normalize a URL or bare host to a scheme+host origin, or null if unusable.
function toTrustedOrigin(value: string): string | null {
  const v = (value || "").trim();
  if (!v) return null;
  try {
    return new URL(v.includes("://") ? v : `https://${v}`).origin;
  } catch {
    return null;
  }
}

// Per-project OAuth trusted origins. This is what better-auth validates the
// post-login callbackURL against — it MUST NOT be a wildcard, or an attacker
// can redirect a victim's freshly-minted session to any origin. We trust only
// the origins this app actually serves from: its dypai.app engine URL, its
// configured auth redirect URL, its platform engine base, and its VERIFIED
// custom domains (control-plane project_domains, status='active'). New custom
// domains propagate within the config/auth-instance cache TTL (≤30 min); call
// invalidateAuthInstance(projectId) to make a just-verified domain live sooner.
/**
 * When a social login is attached to an existing account with the same email.
 * Both sides must have proved the email: the provider says it verified it (no
 * provider is "trusted" to skip that: Discord, GitHub and Microsoft can report
 * unverified emails, and so can Google and Apple for some accounts), and the
 * local account is verified. Otherwise anyone whose provider profile merely
 * claims the owner's email would be signed into the owner's (admin) account.
 */
export const ACCOUNT_LINKING = {
  enabled: true,
  trustedProviders: [] as string[],
  // Explicit (better-auth defaults this to true, but pin it): never
  // auto-link a social login into a pre-existing account whose email is
  // NOT verified. Closes account pre-hijacking — an attacker can't create
  // an unverified email+password account with the victim's email and have
  // the victim's later Google sign-in linked into it.
  requireLocalEmailVerified: true,
};

function buildTrustedOrigins(authConfig: ProjectConfig): string[] {
  const candidates: string[] = [
    authConfig.engine_base_url,
    authConfig.auth_redirect_url,
    settings.ENGINE_BASE_URL,
    ...(authConfig.custom_domains || []),
  ];
  const origins = new Set<string>();
  for (const candidate of candidates) {
    const origin = toTrustedOrigin(candidate);
    if (origin) origins.add(origin);
  }
  return [...origins];
}

function buildPublicActionUrl(
  config: ProjectConfig,
  type: AuthEmailType,
  actionUrl: string,
  token?: string
): string {
  const callbackUrl = resolveAuthCallbackUrl(config, actionUrl);
  logger.debug(`[AuthEmail] buildPublicActionUrl type=${type} actionUrl=${actionUrl} callbackUrl=${callbackUrl} hasToken=${!!token}`);
  if (!callbackUrl || !token) return actionUrl;

  try {
    const publicUrl = new URL(callbackUrl);
    publicUrl.searchParams.set("token", token);

    if (type === "verification") {
      publicUrl.searchParams.set("type", "signup");
    } else if (type === "recovery") {
      publicUrl.searchParams.set("type", "recovery");
    } else if (type === "invite") {
      publicUrl.searchParams.set("type", "invite");
    } else if (type === "magic_link") {
      publicUrl.searchParams.set("type", "magiclink");
    } else if (type === "email_change") {
      publicUrl.searchParams.set("type", "email_change");
    }

    return publicUrl.toString();
  } catch {
    return actionUrl;
  }
}

const advancedAuthOptions = {
  generateId: () => crypto.randomUUID(),
  // Cross-site cookies (gated): an app on a custom domain talks to the engine
  // on {project}.dypai.app, so the OAuth state/PKCE cookies are cross-site and
  // need SameSite=None; Secure. Only applied when MANAGED_OAUTH_ENABLED — with
  // the flag off, cookies keep their current attributes so existing apps are
  // untouched on deploy.
  ...(settings.MANAGED_OAUTH_ENABLED
    ? { defaultCookieAttributes: { sameSite: "none", secure: true } }
    : {}),
} as any;

async function sendAuthEmail(
  config: ProjectConfig,
  to: string,
  type: AuthEmailType,
  actionUrl: string,
  token?: string
): Promise<void> {
  const publicActionUrl = buildPublicActionUrl(config, type, actionUrl, token);
  const senderName =
    (config.smtp_sender_name || "").trim() ||
    (config.project_name || "").trim() ||
    "DYPAI";
  const senderEmail = config.smtp_admin_email || "noreply@dypai.ai";
  const from = `${senderName} <${senderEmail}>`;

  const subjects: Record<string, string> = {
    verification: config.subject_verification || "Verify your email",
    recovery: config.subject_password_reset || "Reset your password",
    invite: config.subject_invite || config.subject_password_reset || "Set up your account",
    email_change: config.subject_email_change || "Confirm email change",
    magic_link: config.subject_magic_link || "Your login link",
  };
  const subject = subjects[type] || "Notification";

  // Use custom template if available, otherwise default
  const templateKey =
    type === "invite"
      ? ("template_invite" as keyof ProjectConfig)
      : type === "recovery"
        ? ("template_recovery" as keyof ProjectConfig)
        : (`template_${type}` as keyof ProjectConfig);
  const customTemplate =
    (config[templateKey] as string | undefined) ||
    (type === "invite" ? config.template_recovery : undefined);

  let html: string;
  if (customTemplate) {
    // Replace variables in custom template
    html = customTemplate
      .replace(/\{\{\s*action_url\s*\}\}/gi, publicActionUrl)
      .replace(/\{\{\s*email\s*\}\}/gi, to)
      .replace(/\{\{\s*subject\s*\}\}/gi, subject)
      .replace(/\{\{\s*sender_name\s*\}\}/gi, senderName);
  } else {
    const bodyCopy =
      type === "invite"
        ? "You have been invited to access this application. Click below to set your password and get started."
        : type === "recovery"
          ? "Click below to reset your password."
          : "Click the button below to continue:";
    html = `
      <div style="font-family: sans-serif; max-width: 500px; margin: 0 auto; padding: 20px;">
        <h2>${subject}</h2>
        <p>${bodyCopy}</p>
        <a href="${publicActionUrl}" style="display: inline-block; background: #4F46E5; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; margin: 16px 0;">
          ${subject}
        </a>
        <p style="color: #666; font-size: 12px;">If the button doesn't work, copy this URL: ${publicActionUrl}</p>
      </div>
    `;
  }

  // Self-host: the machine's own SMTP server (MAIL_TRANSPORT=smtp). The
  // platform routes below are never reached in that mode.
  if (isSmtpMailTransport()) {
    try {
      await sendSmtpMail({ from: smtpFromHeader(senderName), to: [to], subject, html });
      logger.debug(`[AuthEmail] Sent ${type} email to ${to} via SMTP`);
    } catch (error: any) {
      logger.error(`[AuthEmail] SMTP error: ${error?.message || error}`);
    }
    return;
  }

  // Decide route: Resend API (default) or SMTP relay (custom)
  const smtpHost = config.smtp_host;

  if (!smtpHost || smtpHost === "smtp.resend.com") {
    // Resend HTTP API
    const apiKey = config.resend_api_key || settings.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("[AuthEmail] No RESEND_API_KEY configured, email not sent");
      return;
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, html }),
    });
    if (!res.ok) {
      const data = (await res.json()) as any;
      logger.error(`[AuthEmail] Resend error: ${data.message}`);
    } else {
      logger.debug(`[AuthEmail] Sent ${type} email to ${to} via Resend`);
    }
  } else {
    // SMTP Relay
    const relayUrl = settings.SMTP_RELAY_URL;
    const relayKey = settings.SMTP_RELAY_KEY;
    if (!relayUrl || !relayKey) {
      logger.warn("[AuthEmail] SMTP relay not configured, email not sent");
      return;
    }
    const res = await fetch(`${relayUrl}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-relay-key": relayKey },
      body: JSON.stringify({
        smtp: { host: smtpHost, port: parseInt(config.smtp_port) || 587, user: config.smtp_user, pass: config.smtp_pass },
        email: { from, to, subject, html },
      }),
    });
    if (!res.ok) {
      const data = (await res.json()) as any;
      logger.error(`[AuthEmail] SMTP relay error: ${data.detail || data.error}`);
    } else {
      logger.debug(`[AuthEmail] Sent ${type} email to ${to} via SMTP relay`);
    }
  }
}

// ─── LRU Cache for auth instances ────────────────────────────────────────────

const MAX_AUTH_INSTANCES = 200;
const AUTH_INSTANCE_TTL_MS = 30 * 60 * 1000; // 30 min (longer than config cache — auth instances are expensive to create)

interface AuthEntry {
  auth: BetterAuthInstance;
  lastUsedAt: number;
}

const authInstances = new Map<string, AuthEntry>();

// Track which projects have had migrations run
const migratedProjects = new Set<string>();

// Lock to prevent duplicate instance creation for the same project
const creationLocks = new Map<string, Promise<BetterAuthInstance>>();

async function getOrCreateAuthInstance(projectId: string, config: ProjectConfig): Promise<BetterAuthInstance> {
  const existing = authInstances.get(projectId);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return existing.auth;
  }

  // If another request is already creating this instance, wait for it
  const pending = creationLocks.get(projectId);
  if (pending) return pending;

  // Create with lock to prevent duplicate creation
  const promise = createAndCacheInstance(projectId, config);
  creationLocks.set(projectId, promise);
  try {
    return await promise;
  } finally {
    creationLocks.delete(projectId);
  }
}

async function createAndCacheInstance(projectId: string, config: ProjectConfig): Promise<BetterAuthInstance> {
  // Evict oldest if at capacity
  if (authInstances.size >= MAX_AUTH_INSTANCES) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [key, entry] of authInstances) {
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        oldestKey = key;
      }
    }
    if (oldestKey) authInstances.delete(oldestKey);
  }

  const auth = await createAuthInstance(config);

  // Run migrations on first use for this project (creates tables if they don't exist)
  if (!migratedProjects.has(projectId)) {
    try {
      const { getMigrations } = await import("better-auth/db/migration");
      const { runMigrations } = await getMigrations(auth.options);
      await runMigrations();
      migratedProjects.add(projectId);
      logger.debug(`[AuthService] Migrations OK for ${projectId}`);
    } catch (error) {
      logger.debug(`[AuthService] Migration skipped for ${projectId} (tables may already exist)`);
      migratedProjects.add(projectId); // Don't retry on next request
    }
  }

  authInstances.set(projectId, { auth, lastUsedAt: Date.now() });
  logger.debug(`[AuthService] Instance created for ${projectId} (${authInstances.size} active)`);
  return auth;
}

// ─── Instance Factory ────────────────────────────────────────────────────────

// ─── OAuth credentials from project DB ───────────────────────────────────────

interface OAuthProviderCreds {
  clientId: string;
  clientSecret: string;
  redirectURI?: string;
}

interface OAuthCreds {
  google?: OAuthProviderCreds;
  github?: OAuthProviderCreds;
  apple?: OAuthProviderCreds;
  discord?: OAuthProviderCreds;
  microsoft?: OAuthProviderCreds;
}

type CredentialData = Record<string, any> | string | null;

async function decryptProjectCredential(credentialId: string | null | undefined): Promise<CredentialData> {
  if (!credentialId) return null;

  try {
    const { decryptData } = await import("./encryption");
    const [cred] = await sql`
      SELECT data_encrypted
      FROM system.credentials
      WHERE id = ${credentialId}::uuid
      LIMIT 1
    `;
    return cred?.data_encrypted ? decryptData(cred.data_encrypted) : null;
  } catch (error) {
    logger.debug(`[AuthService] Could not load auth credential ${credentialId}`, error);
    return null;
  }
}

function pickString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function pickNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function ensureAuthConfigInviteColumns(): Promise<void> {
  try {
    await sql.unsafe(`
      ALTER TABLE system.auth_config ADD COLUMN IF NOT EXISTS subject_invite TEXT;
      ALTER TABLE system.auth_config ADD COLUMN IF NOT EXISTS template_invite TEXT;
    `);
  } catch {
    // Columns may already exist or auth_config may be unavailable in dedicated mode tests.
  }
}

async function loadProjectAuthConfig(config: ProjectConfig): Promise<ProjectConfig> {
  try {
    await ensureAuthConfigInviteColumns();
    const rows = await sql`
      SELECT
        allow_public_signup,
        default_signup_role,
        require_email_verification,
        send_verification_on_signup,
        email_provider,
        resend_credential_id,
        smtp_credential_id,
        smtp_host,
        smtp_port,
        smtp_user,
        sender_name,
        sender_email,
        subject_verification,
        subject_password_reset,
        subject_email_change,
        subject_magic_link,
        auth_redirect_url,
        password_min_length,
        session_duration_seconds,
        template_verification,
        template_password_reset,
        template_email_change,
        template_magic_link
      FROM system.auth_config
      WHERE id = 'default'
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) {
      throw new Error("system.auth_config is missing the default row");
    }

    const next: ProjectConfig = {
      ...config,
      allow_public_signup: row.allow_public_signup,
      require_email_verification: row.require_email_verification,
      send_verification_on_signup: row.send_verification_on_signup,
      email_provider: row.email_provider,
      smtp_host: row.smtp_host,
      smtp_port: String(row.smtp_port || config.smtp_port || 587),
      smtp_user: row.smtp_user || "",
      smtp_admin_email: row.sender_email,
      smtp_sender_name: row.sender_name,
      subject_verification: row.subject_verification,
      subject_password_reset: row.subject_password_reset,
      subject_email_change: row.subject_email_change,
      subject_magic_link: row.subject_magic_link,
      auth_redirect_url: row.auth_redirect_url || "",
      password_min_length: Number(row.password_min_length || 8),
      session_duration_seconds: Number(row.session_duration_seconds || 604800),
      template_verification: row.template_verification || undefined,
      template_recovery: row.template_password_reset || undefined,
      template_email_change: row.template_email_change || undefined,
      template_magic_link: row.template_magic_link || undefined,
    };

    // Invite columns may not exist yet on older projects — never break auth for them.
    try {
      const inviteRows = await sql`
        SELECT subject_invite, template_invite
        FROM system.auth_config
        WHERE id = 'default'
        LIMIT 1
      `;
      next.subject_invite = inviteRows[0]?.subject_invite || undefined;
      next.template_invite = inviteRows[0]?.template_invite || undefined;
    } catch {
      // Columns not provisioned yet; invite emails fall back to recovery copy.
    }

    const resendCred = await decryptProjectCredential(row.resend_credential_id);
    if (resendCred && typeof resendCred === "object") {
      next.resend_api_key = pickString(resendCred.apiKey) || pickString(resendCred.resendApiKey) || next.resend_api_key;
    } else if (typeof resendCred === "string") {
      next.resend_api_key = resendCred || next.resend_api_key;
    }

    const smtpCred = await decryptProjectCredential(row.smtp_credential_id);
    if (smtpCred && typeof smtpCred === "object") {
      next.smtp_host = pickString(smtpCred.host) || next.smtp_host;
      next.smtp_port = String(pickNumber(smtpCred.port, Number(next.smtp_port) || 587));
      next.smtp_user = pickString(smtpCred.user) || pickString(smtpCred.username) || next.smtp_user;
      next.smtp_pass = pickString(smtpCred.pass) || pickString(smtpCred.password) || next.smtp_pass;
    }

    return next;
  } catch (error) {
    logger.error("[AuthService] Could not load required system.auth_config", error);
    throw error;
  }
}

async function isPublicSignupAllowed(): Promise<boolean> {
  const rows = await sql`
    SELECT allow_public_signup
    FROM system.auth_config
    WHERE id = 'default'
    LIMIT 1
  `;
  if (!rows[0]) {
    throw new Error("system.auth_config is missing the default row");
  }
  return rows[0].allow_public_signup !== false;
}

function parseProviderConfig(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (typeof raw === "object") {
    return raw as Record<string, unknown>;
  }
  return {};
}

function getManagedProviderCreds(
  provider: keyof OAuthCreds,
  relayBase: string
): OAuthProviderCreds | null {
  // Master switch: managed providers stay off until explicitly enabled, even
  // if the credentials/relay env vars are set.
  if (!settings.MANAGED_OAUTH_ENABLED) return null;
  const relayUrl = relayBase.replace(/\/$/, "");
  if (provider === "google") {
    const clientId = settings.DYPAI_MANAGED_GOOGLE_CLIENT_ID;
    const clientSecret = settings.DYPAI_MANAGED_GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret || !relayUrl) return null;
    return {
      clientId,
      clientSecret,
      redirectURI: `${relayUrl}/google`,
    };
  }
  return null;
}

async function loadOAuthCredentials(dbUrl: string): Promise<OAuthCreds> {
  const postgres = (await import("postgres")).default;
  const sql = postgres(dbUrl, { max: 1, idle_timeout: 5 });
  const result: OAuthCreds = {};
  const relayBase = settings.DYPAI_OAUTH_RELAY_URL || "";

  try {
    const { decryptData } = await import("./encryption");
    const rows = await sql`
      SELECT p.provider, p.credential_id, p.config, c.data_encrypted
      FROM system.auth_providers p
      LEFT JOIN system.credentials c ON c.id = p.credential_id
      WHERE p.enabled = TRUE
        AND p.provider IN ('google', 'github', 'apple', 'discord', 'microsoft')
    `;

    for (const row of rows) {
      const provider = row.provider as keyof OAuthCreds;
      const config = parseProviderConfig(row.config);
      const isManaged = config.managed === true;

      if (isManaged) {
        const managedCreds = getManagedProviderCreds(provider, relayBase);
        if (managedCreds) {
          result[provider] = managedCreds;
        }
        continue;
      }

      if (!row.data_encrypted) continue;
      const data = decryptData(row.data_encrypted);
      if (!data?.clientId || !data?.clientSecret) continue;
      result[provider] = { clientId: data.clientId, clientSecret: data.clientSecret };
    }
  } catch (error) {
    logger.debug(`[AuthService] No OAuth credentials found`, error);
  } finally {
    await sql.end();
  }

  return result;
}

async function getConfiguredSignupRole(): Promise<string> {
  try {
    const rows = await sql`
      SELECT NULLIF(TRIM(default_signup_role), '') AS default_signup_role
      FROM system.auth_config
      WHERE id = 'default'
      LIMIT 1
    `;
    return rows[0]?.default_signup_role || "";
  } catch (error: any) {
    if (error?.code !== "42P01") {
      logger.warn("[AuthService] Could not read system.auth_config.default_signup_role", error);
    }
    return "";
  }
}

async function resolveSignupDefaultRole(): Promise<{ role: string | null; warning?: string }> {
  const configuredRole = await getConfiguredSignupRole();
  if (!configuredRole) {
    return {
      role: null,
      warning: "No default signup role configured. Set system.auth_config.default_signup_role.",
    };
  }

  try {
    const rows = await sql`
      SELECT name
      FROM system.roles
      WHERE name = ${configuredRole}
      LIMIT 1
    `;

    const role = rows[0]?.name;
    if (role) return { role };

    return {
      role: null,
      warning: `Configured signup role '${configuredRole}' does not exist in system.roles.`,
    };
  } catch (error) {
    logger.warn("[AuthService] Could not resolve default signup role", error);
    return {
      role: null,
      warning: "Could not resolve default signup role.",
    };
  }
}

async function assignDefaultRoleAfterSignup(
  body: any,
  signupLink?: SignupLinkContext | null
): Promise<{ body: any; warning?: string }> {
  const userId = body?.user?.id || body?.session?.user?.id;
  if (!userId) return { body };

  if (signupLink) {
    try {
      let updatedUser: any = null;

      if (signupLink.role) {
        const rows = await sql`
          UPDATE auth."user"
          SET role = ${signupLink.role}, "updatedAt" = NOW()
          WHERE id = ${userId}
          RETURNING id, email, name, role, metadata
        `;
        updatedUser = rows[0];
      } else {
        const rows = await sql`
          SELECT id, email, name, role, metadata
          FROM auth."user"
          WHERE id = ${userId}
          LIMIT 1
        `;
        updatedUser = rows[0];
      }

      if (updatedUser && signupLink.userMetadata && Object.keys(signupLink.userMetadata).length > 0) {
        const currentMetadata =
          typeof updatedUser.metadata === "string" && updatedUser.metadata
            ? JSON.parse(updatedUser.metadata)
            : {};
        const mergedMetadata = { ...currentMetadata, ...signupLink.userMetadata };
        const mergedRows = await sql`
          UPDATE auth."user"
          SET metadata = ${JSON.stringify(mergedMetadata)}, "updatedAt" = NOW()
          WHERE id = ${userId}
          RETURNING id, email, name, role, metadata
        `;
        updatedUser = mergedRows[0] || updatedUser;
      }

      await import("./signup-links").then(({ consumeSignupLink }) =>
        consumeSignupLink(signupLink.linkId)
      );

      if (updatedUser) {
        const nextUser = {
          ...(body.user || body.session?.user || {}),
          role: updatedUser.role,
          app_metadata: {
            ...((body.user || body.session?.user || {}).app_metadata || {}),
            role: updatedUser.role,
          },
        };

        return {
          body: {
            ...body,
            user: nextUser,
            session: body.session
              ? {
                  ...body.session,
                  user: nextUser,
                }
              : body.session,
          },
        };
      }
    } catch (error) {
      logger.warn(`[AuthService] Could not apply signup link to user ${userId}`, error);
    }
  }

  const { role, warning } = await resolveSignupDefaultRole();
  if (!role) {
    logger.warn(`[AuthService] Signup created user ${userId} without app role. ${warning || ""}`);
    return { body: { ...body, role_warning: warning }, warning };
  }

  try {
    const rows = await sql`
      UPDATE auth."user"
      SET role = ${role}, "updatedAt" = NOW()
      WHERE id = ${userId}
      RETURNING id, email, name, role
    `;

    const updatedUser = rows[0];
    if (!updatedUser) return { body };

    const nextUser = {
      ...(body.user || body.session?.user || {}),
      role: updatedUser.role,
      app_metadata: {
        ...((body.user || body.session?.user || {}).app_metadata || {}),
        role: updatedUser.role,
      },
    };

    return {
      body: {
        ...body,
        user: nextUser,
        session: body.session
          ? {
              ...body.session,
              user: nextUser,
            }
          : body.session,
      },
    };
  } catch (error) {
    logger.warn(`[AuthService] Could not assign default signup role to user ${userId}`, error);
    return {
      body: {
        ...body,
        role_warning: "Account created, but the default signup role could not be assigned.",
      },
      warning: "Account created, but the default signup role could not be assigned.",
    };
  }
}

type OAuthCallbackUserResult =
  | { allowed: true }
  | { allowed: false; errorCode: string; errorDescription: string };

async function handleOAuthCallbackUser(sessionToken: string): Promise<OAuthCallbackUserResult> {
  const rawToken = sessionToken.split(".")[0];
  if (!rawToken) return { allowed: true };

  const rows = await sql`
    SELECT u.id, u.role
    FROM auth.session s
    JOIN auth."user" u ON u.id = s."userId"
    WHERE s.token = ${rawToken}
    LIMIT 1
  `;
  const user = rows[0] as { id: string; role: string | null } | undefined;
  if (!user) return { allowed: true };

  const role = user.role;
  if (role != null && String(role).trim() !== "") {
    return { allowed: true };
  }

  if (isPoolMode() && !(await isPublicSignupAllowed())) {
    await sql`DELETE FROM auth."user" WHERE id = ${user.id}`;
    return {
      allowed: false,
      errorCode: "signup_disabled",
      errorDescription: "Public signup is disabled",
    };
  }

  const signupRole = await resolveSignupDefaultRole();
  if (!signupRole.role) {
    await sql`DELETE FROM auth."user" WHERE id = ${user.id}`;
    return {
      allowed: false,
      errorCode: "signup_role_not_configured",
      errorDescription: signupRole.warning || "Default signup role is not configured",
    };
  }

  await sql`
    UPDATE auth."user"
    SET role = ${signupRole.role}, "updatedAt" = NOW()
    WHERE id = ${user.id}
  `;

  return { allowed: true };
}

// ─── Instance Factory ────────────────────────────────────────────────────────

async function createAuthInstance(config: ProjectConfig): Promise<BetterAuthInstance> {
  const { Pool } = require("pg");
  const authConfig = await loadProjectAuthConfig(config);

  // Use auth schema — append search_path to connection string
  const dbUrl = authConfig.database_url.includes("?")
    ? `${authConfig.database_url}&options=-csearch_path%3Dauth,public`
    : `${authConfig.database_url}?options=-csearch_path%3Dauth,public`;

  // Load OAuth credentials from project DB
  const oauth = await loadOAuthCredentials(authConfig.database_url);

  // Build social providers config dynamically
  const socialProviders: Record<string, any> = {};
  if (oauth.google) socialProviders.google = oauth.google;
  if (oauth.github) socialProviders.github = oauth.github;
  if (oauth.apple) socialProviders.apple = oauth.apple;
  if (oauth.discord) socialProviders.discord = oauth.discord;
  if (oauth.microsoft) socialProviders.microsoft = oauth.microsoft;

  return betterAuth({
    database: new Pool({
      connectionString: dbUrl,
      max: 3,
      idleTimeoutMillis: 30000,
    }),
    basePath: AUTH_BASE_PATH,
    baseURL: authConfig.engine_base_url || undefined,
    secret: authConfig.jwt_secret,
    // Gated: strict per-project allow-list only when managed OAuth is enabled.
    // Off → keep the previous ["*"] so deploying never breaks existing logins.
    trustedOrigins: settings.MANAGED_OAUTH_ENABLED ? buildTrustedOrigins(authConfig) : ["*"],
    emailAndPassword: {
      enabled: true,
      autoSignIn: !authConfig.require_email_verification,
      requireEmailVerification: authConfig.require_email_verification,
      minPasswordLength: authConfig.password_min_length,
      sendResetPassword: async ({ user, url, token }) => {
        const context = authEmailContextStorage.getStore() || "recovery";
        const emailType: AuthEmailType = context === "invite" ? "invite" : "recovery";
        logger.debug(
          `[AuthEmail] sendResetPassword context=${context} url=${url} token=${token ? token.substring(0, 8) + "..." : "null"}`
        );
        void sendAuthEmail(authConfig, user.email, emailType, url, token);
      },
    },
    emailVerification: {
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url, token }) => {
        void sendAuthEmail(authConfig, user.email, "verification", url, token);
      },
      sendOnSignUp: authConfig.send_verification_on_signup,
    },
    socialProviders: Object.keys(socialProviders).length > 0 ? socialProviders : undefined,
    account: { accountLinking: ACCOUNT_LINKING },
    session: {
      expiresIn: authConfig.session_duration_seconds,
      updateAge: Math.floor(authConfig.session_duration_seconds / 7),
    },
    plugins: [
      twoFactor(),
      magicLink({
        sendMagicLink: async ({ email, url, token }) => {
          void sendAuthEmail(authConfig, email, "magic_link", url, token);
        },
      }),
      bearer(),
      organization(),
      admin(),
      jwtPlugin({
        jwt: {
          issuer: "dypai-auth",
          audience: "authenticated",
          expirationTime: `${authConfig.session_duration_seconds || 604800}s`,
          definePayload: ({ user, session }) => ({
            sub: user.id,
            email: user.email,
            role: (user as any).role || "authenticated",
            user_metadata: {
              name: user.name,
              image: user.image,
            },
            app_metadata: {
              role: (user as any).role || "user",
            },
          }),
        },
      }),
    ],
    advanced: advancedAuthOptions,
    user: {
      changeEmail: {
        enabled: true,
        sendChangeEmailConfirmation: async ({
          newEmail,
          url,
          token,
        }: {
          newEmail: string;
          url: string;
          token: string;
        }) => {
          await sendAuthEmail(authConfig, newEmail, "email_change", url, token);
        },
      },
      // Free-form user metadata — stored as JSON string in a TEXT column.
      // Devs read/write via `user.metadata` (JSON.parse/stringify at boundaries).
      // The admin panel exposes a key-value editor over this field.
      additionalFields: {
        metadata: {
          type: "string",
          required: false,
        },
      },
    },
  });
}

// ─── Dedicated mode instance (singleton) ─────────────────────────────────────

let dedicatedAuthInstance: BetterAuthInstance | null = null;
let dedicatedAuthReady: Promise<BetterAuthInstance> | null = null;

async function getDedicatedAuth(): Promise<BetterAuthInstance> {
  if (dedicatedAuthInstance) return dedicatedAuthInstance;
  if (dedicatedAuthReady) return dedicatedAuthReady;

  dedicatedAuthReady = (async () => {
    const { Pool } = require("pg");
    const auth = betterAuth({
      database: new Pool({
        connectionString: settings.DATABASE_URL || "",
        max: 3,
        idleTimeoutMillis: 30000,
      }),
      basePath: AUTH_BASE_PATH,
      secret: settings.GOTRUE_JWT_SECRET || settings.JWT_SECRET || settings.SECRET_KEY || "",
      emailAndPassword: {
        enabled: true,
        autoSignIn: true,
      },
      session: {
        expiresIn: 60 * 60 * 24 * 7,
        updateAge: 60 * 60 * 24,
      },
      advanced: advancedAuthOptions,
      plugins: [
        bearer(),
        jwtPlugin({
          jwt: {
            issuer: "dypai-auth",
            audience: "authenticated",
            expirationTime: "7d",
            definePayload: ({ user }) => ({
              sub: user.id,
              email: user.email,
              role: (user as any).role || "authenticated",
              user_metadata: { name: user.name, image: user.image },
              app_metadata: { role: (user as any).role || "user" },
            }),
          },
        }),
      ],
    });

    // Run migrations to create jwks table (and any other missing tables)
    try {
      const { getMigrations } = await import("better-auth/db/migration");
      const { runMigrations } = await getMigrations(auth.options);
      await runMigrations();
      logger.debug("[AuthService] Dedicated mode migrations OK");
    } catch (error) {
      logger.debug("[AuthService] Dedicated mode migrations skipped (tables may already exist)");
    }

    dedicatedAuthInstance = auth;
    return auth;
  })();

  return dedicatedAuthReady;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Get the auth instance for the current request context.
 * In pool mode: resolves from AsyncLocalStorage (project-scoped).
 * In dedicated mode: returns the singleton instance.
 */
export async function getAuthInstance(): Promise<BetterAuthInstance> {
  if (!isPoolMode()) {
    return getDedicatedAuth();
  }

  const projectId = requestProjectIdStorage.getStore();
  const config = requestConfigStorage.getStore();

  if (!projectId || !config) {
    throw new Error("Auth: no project context (projectMiddleware not applied?)");
  }

  return getOrCreateAuthInstance(projectId, config);
}

/**
 * Handle an auth request (signup, login, etc.)
 * Delegates to the project-scoped better-auth instance.
 *
 * The JWT plugin handles token generation natively:
 * - On /get-session: JWT is added as `set-auth-jwt` response header (plugin hook)
 * - On /token: JWT is returned in the response body (plugin endpoint)
 * - On sign-in/sign-up/verify: we read the `set-auth-jwt` header (if present)
 *   or make an internal /token call, then inject the JWT into the response body
 *   so the SDK can read it directly.
 */
export async function handleAuthRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const isSignUpRequest = url.pathname.includes("/sign-up") && request.method === "POST";
  const isPasswordResetRequest =
    request.method === "POST" &&
    (url.pathname.endsWith("/request-password-reset") ||
      url.pathname.endsWith("/forgot-password"));

  if (url.pathname.endsWith("/signup-link/validate") && request.method === "GET") {
    const token = url.searchParams.get("token");
    const { validateSignupLinkToken } = await import("./signup-links");
    const result = await validateSignupLinkToken(token);
    return Response.json(result);
  }

  // Code-exchange: swap a single-use OAuth code (delivered in the callback
  // fragment) for the real session token, over a background POST so the token
  // never sits in a URL. Single-use + 2min TTL, enforced in Redis.
  if (url.pathname.endsWith("/oauth-exchange") && request.method === "POST") {
    const body: any = await request.clone().json().catch(() => ({}));
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    const { redeemOAuthExchangeCode } = await import("./oauth-exchange");
    const redeemed = code ? await redeemOAuthExchangeCode(code) : null;
    if (!redeemed) {
      return Response.json(
        { error: "invalid_code", message: "The exchange code is invalid, already used, or expired." },
        { status: 400 },
      );
    }
    return Response.json({
      session_token: redeemed.sessionToken,
      type: "oauth",
      expires_in: redeemed.expiresIn,
    });
  }

  let signupLinkContext: SignupLinkContext | null = null;
  let authRequest = request;

  if (isSignUpRequest) {
    try {
      const reqBody: any = await request.clone().json().catch(() => ({}));
      const signupToken = reqBody?.signup_token || reqBody?.signupToken;
      if (signupToken) {
        const { getSignupLinkByToken, validateSignupLinkState } = await import("./signup-links");
        const link = await getSignupLinkByToken(String(signupToken).trim());
        const state = validateSignupLinkState(link);
        if (!state.valid || !state.link) {
          return Response.json(
            {
              error: "INVALID_SIGNUP_LINK",
              message: state.reason || "Invalid signup link",
            },
            { status: 403 },
          );
        }

        signupLinkContext = {
          linkId: state.link.id,
          role: state.link.role,
          userMetadata: state.link.user_metadata || {},
        };
      }

      const { body: sanitizedBody, strippedFields } = sanitizeSignupRequestBody(
        reqBody && typeof reqBody === "object" ? reqBody : {}
      );

      if (strippedFields.length > 0) {
        logger.warn(
          `[AuthService] Signup body stripped disallowed fields: ${strippedFields.join(", ")}`,
          { project_id: currentProjectId(), stripped_fields: strippedFields }
        );
      }

      authRequest = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(sanitizedBody),
      });
    } catch {
      // Fail-open: fall through with the original request.
    }
  }

  if (isPoolMode() && isSignUpRequest && !signupLinkContext) {
    if (!(await isPublicSignupAllowed())) {
      return Response.json(
        { error: "SIGNUP_DISABLED", message: "Public signup is disabled for this app." },
        { status: 403 },
      );
    }

    const signupRole = await resolveSignupDefaultRole();
    if (!signupRole.role) {
      // The app's configuration, not a crash: 503 with a message the app can
      // show, and the reason for its owner (a 500 read as "the server broke").
      logger.warn(`[AuthService] Signup refused: ${signupRole.warning || "no default signup role"}`, { project_id: currentProjectId() });
      return Response.json(
        {
          error: "SIGNUP_ROLE_NOT_CONFIGURED",
          message: "Sign-up is not available for this app right now. Please contact the app's owner.",
          detail: `${signupRole.warning || "The app default signup role is not configured."} The app owner must create that role or set system.auth_config.default_signup_role to an existing one.`,
        },
        { status: 503 },
      );
    }
  }

  const auth = await getAuthInstance();

  const resolvePasswordResetEmailContext = (): AuthEmailContext => {
    const headerContext = request.headers.get("x-dypai-email-context")?.trim().toLowerCase();
    return headerContext === "invite" ? "invite" : "recovery";
  };

  // For /reset-password: capture user email + new password BEFORE calling the handler
  // so we can auto-sign-in the user after the reset succeeds.
  let resetEmail: string | null = null;
  let resetNewPassword: string | null = null;
  if (url.pathname.endsWith("/reset-password") && request.method === "POST") {
    try {
      const reqClone = request.clone();
      const reqBody: any = await reqClone.json().catch(() => ({}));
      const resetToken = reqBody?.token;
      resetNewPassword = reqBody?.newPassword || null;
      if (resetToken) {
        const ctx = await (auth as any).$context;
        const verif = await ctx?.internalAdapter?.findVerificationValue(`reset-password:${resetToken}`);
        if (verif?.value) {
          const user = await ctx?.internalAdapter?.findUserById(verif.value);
          if (user?.email) {
            resetEmail = user.email;
          }
        }
      }
    } catch {
      // Ignore, no auto-session
    }
  }

  const runAuthHandler = async (): Promise<Response> => {
    if (isPasswordResetRequest) {
      const context = resolvePasswordResetEmailContext();
      return authEmailContextStorage.run(context, () => auth.handler(authRequest));
    }

    return auth.handler(authRequest);
  };

  const response = await runAuthHandler();

  const isOAuthCallback =
    request.method === "GET" &&
    /\/callback\/[^/]+\/?$/.test(url.pathname) &&
    (response.status === 301 || response.status === 302 || response.status === 307 || response.status === 308);

  if (isOAuthCallback) {
    const location = response.headers.get("Location");
    const sessionToken = extractSessionTokenFromResponseHeaders(response.headers);
    if (location && sessionToken) {
      const oauthUserResult = await handleOAuthCallbackUser(sessionToken);
      const newHeaders = new Headers(response.headers);

      if (!oauthUserResult.allowed) {
        const newLocation = appendOAuthErrorHash(
          location,
          "access_denied",
          oauthUserResult.errorCode,
          oauthUserResult.errorDescription,
        );
        newHeaders.set("Location", newLocation);
        return new Response(null, {
          status: response.status,
          headers: newHeaders,
        });
      }

      const config = requestConfigStorage.getStore();
      const expiresIn = config?.session_duration_seconds || 604800;
      // Code-exchange (gated): put a single-use code in the fragment, not the
      // session token. Only when managed OAuth is enabled — with the flag off,
      // keep the legacy token hash so existing apps (with older SDKs that read
      // #access_token) keep working on deploy. Also falls back to the token
      // hash if Redis is unavailable.
      let newLocation: string;
      if (settings.MANAGED_OAUTH_ENABLED) {
        const { mintOAuthExchangeCode } = await import("./oauth-exchange");
        const exchangeCode = await mintOAuthExchangeCode(sessionToken, expiresIn);
        newLocation = exchangeCode
          ? appendOAuthCodeHash(location, exchangeCode, expiresIn)
          : appendOAuthSessionHash(location, sessionToken, expiresIn);
      } else {
        newLocation = appendOAuthSessionHash(location, sessionToken, expiresIn);
      }
      newHeaders.set("Location", newLocation);
      return new Response(null, {
        status: response.status,
        headers: newHeaders,
      });
    }
  }

  const isSocialSignIn =
    request.method === "POST" &&
    url.pathname.endsWith("/sign-in/social") &&
    response.ok;

  if (isSocialSignIn) {
    try {
      const cloned = response.clone();
      const body: any = await cloned.json();
      const authUrl = body?.url || body?.data?.url;
      if (authUrl && typeof authUrl === "string") {
        const projectId = currentProjectId();
        const relayBase = settings.DYPAI_OAUTH_RELAY_URL;
        if (projectId && relayBase) {
          const rewrittenUrl = appendProjectToAuthorizationState(authUrl, projectId, relayBase);
          const enriched = {
            ...body,
            url: rewrittenUrl,
            ...(body?.data ? { data: { ...body.data, url: rewrittenUrl } } : {}),
          };
          return new Response(JSON.stringify(enriched), {
            status: response.status,
            headers: new Headers(response.headers),
          });
        }
      }
    } catch {
      // Return original response below.
    }
  }

  const isSessionResponse =
    url.pathname.includes("/sign-in") ||
    url.pathname.includes("/sign-up") ||
    url.pathname.includes("/magic-link/verify") ||
    url.pathname.includes("/verify-email");

  if (isSessionResponse && response.ok) {
    try {
      const clonedResponse = response.clone();
      let body: any = await clonedResponse.json();
      const isSignUpResponse = url.pathname.includes("/sign-up");

      if (isSignUpResponse) {
        const assigned = await assignDefaultRoleAfterSignup(body, signupLinkContext);
        body = assigned.body;
      }

      // Extract the session token (better-auth's opaque token) for the SDK
      const sessionToken =
        body?.token ||
        body?.session?.token ||
        body?.session?.accessToken ||
        body?.session?.access_token;

      if (!sessionToken) {
        return new Response(JSON.stringify(body), {
          status: response.status,
          headers: new Headers(response.headers),
        });
      }

      // Get JWT from the set-auth-jwt header (JWT plugin hook may have set it)
      // or from the /get-session hook via internal call. On signup we always
      // fetch it after assigning the default role so the JWT carries the role.
      let jwt = isSignUpResponse ? null : response.headers.get("set-auth-jwt");

      if (!jwt) {
        // Make an internal request to /auth/token to get the JWT
        // using the session token we just received
        try {
          const tokenUrl = new URL(`${AUTH_BASE_PATH}/token`, request.url);
          const tokenReq = new Request(tokenUrl.toString(), {
            method: "GET",
            headers: {
              Authorization: `Bearer ${sessionToken}`,
            },
          });
          const tokenRes = await auth.handler(tokenReq);
          if (tokenRes.ok) {
            const tokenData: any = await tokenRes.json();
            jwt = tokenData?.token || null;
          }
        } catch (e) {
          logger.warn("[AuthService] Could not fetch JWT after sign-in:", e);
        }
      }

      if (!jwt) {
        return new Response(JSON.stringify(body), {
          status: response.status,
          headers: new Headers(response.headers),
        });
      }

      // Inject the JWT into the response body alongside the session token.
      // The SDK stores: session_token (for auth ops) + jwt (for API calls)
      const rawUser = body?.user || body?.session?.user;
      const rawRefreshToken =
        body?.refreshToken ||
        body?.refresh_token ||
        body?.session?.refreshToken ||
        body?.session?.refresh_token;

      const enrichedBody = {
        ...body,
        jwt,
        // Keep session_token explicit so SDK can distinguish
        session_token: sessionToken,
        refreshToken: rawRefreshToken,
        refresh_token: rawRefreshToken,
        user: rawUser,
      };

      const newHeaders = new Headers(response.headers);
      return new Response(JSON.stringify(enrichedBody), {
        status: response.status,
        headers: newHeaders,
      });
    } catch {
      // JSON parse failed — return original response
    }
  }

  // For /reset-password: after successful reset, auto-sign-in the user with the
  // new password so they land on the app already logged in (Supabase-like UX).
  if (
    url.pathname.endsWith("/reset-password") &&
    request.method === "POST" &&
    response.ok &&
    resetEmail &&
    resetNewPassword
  ) {
    try {
      const clonedResponse = response.clone();
      const body: any = await clonedResponse.json();
      if (body?.status !== true) return response;

      // Internal call to /auth/sign-in/email with the new password
      const signInUrl = new URL(`${AUTH_BASE_PATH}/sign-in/email`, request.url);
      const signInReq = new Request(signInUrl.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: resetEmail, password: resetNewPassword }),
      });
      const signInRes = await auth.handler(signInReq);
      if (!signInRes.ok) return response;

      const signInData: any = await signInRes.json();
      const sessionToken =
        signInData?.token ||
        signInData?.session?.token ||
        signInData?.session?.accessToken ||
        signInData?.session?.access_token;

      if (!sessionToken) return response;

      // Get JWT
      let jwt: string | null = signInRes.headers.get("set-auth-jwt");
      if (!jwt) {
        try {
          const tokenUrl = new URL(`${AUTH_BASE_PATH}/token`, request.url);
          const tokenReq = new Request(tokenUrl.toString(), {
            method: "GET",
            headers: { Authorization: `Bearer ${sessionToken}` },
          });
          const tokenRes = await auth.handler(tokenReq);
          if (tokenRes.ok) {
            const tokenData: any = await tokenRes.json();
            jwt = tokenData?.token || null;
          }
        } catch {}
      }

      if (!jwt) return response;

      const enrichedBody = {
        ...body,
        jwt,
        session_token: sessionToken,
        user: signInData?.user || signInData?.session?.user,
        session: signInData?.session,
      };

      return new Response(JSON.stringify(enrichedBody), {
        status: response.status,
        headers: new Headers(response.headers),
      });
    } catch (e) {
      logger.warn("[AuthService] Auto-sign-in after reset failed:", e);
      return response;
    }
  }

  // For /get-session responses, also inject JWT into body (not just header)
  if (url.pathname.includes("/get-session") && response.ok) {
    try {
      const jwt = response.headers.get("set-auth-jwt");
      if (jwt) {
        const body: any = await response.json();
        const enrichedBody = { ...body, jwt };
        const newHeaders = new Headers(response.headers);
        return new Response(JSON.stringify(enrichedBody), {
          status: response.status,
          headers: newHeaders,
        });
      }
    } catch {
      // Return original if anything fails
    }
  }

  return response;
}

// ─── Stats ───────────────────────────────────────────────────────────────────

export function getAuthStats() {
  return {
    activeInstances: authInstances.size,
    maxInstances: MAX_AUTH_INSTANCES,
  };
}

export function invalidateAuthInstance(projectId: string): void {
  authInstances.delete(projectId);
}

export async function sendUserInviteEmail(
  config: ProjectConfig,
  params: { email: string; role?: string; redirectTo?: string }
): Promise<{ user_id: string; email: string; email_sent: boolean }> {
  const authConfig = await loadProjectAuthConfig(config);
  const normalizedEmail = params.email.toLowerCase().trim();
  const { userId } = await ensureInviteUser(normalizedEmail, params.role);
  const expiresIn = 7 * 24 * 60 * 60;
  const { token } = await createPasswordResetVerification(userId, expiresIn);
  const callbackUrl = resolveAuthRedirectUrl(authConfig, params.redirectTo, "/set-password");
  const actionLink = buildActionLinkUrl(callbackUrl, token, "invite");

  try {
    await sendAuthEmail(authConfig, normalizedEmail, "invite", actionLink, token);
    return { user_id: userId, email: normalizedEmail, email_sent: true };
  } catch (error) {
    logger.warn("[AuthService] Failed to send invite email:", error);
    return { user_id: userId, email: normalizedEmail, email_sent: false };
  }
}

// ─── Periodic cleanup ────────────────────────────────────────────────────────

setInterval(() => {
  const now = Date.now();
  const toEvict: string[] = [];
  for (const [key, entry] of authInstances) {
    if (now - entry.lastUsedAt > AUTH_INSTANCE_TTL_MS) {
      toEvict.push(key);
    }
  }
  for (const key of toEvict) {
    authInstances.delete(key);
  }
  if (toEvict.length > 0) {
    logger.debug(`[AuthService] Evicted ${toEvict.length} idle instances (${authInstances.size} active)`);
  }
}, 60000);
