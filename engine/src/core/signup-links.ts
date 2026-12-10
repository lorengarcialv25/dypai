/**
 * signup-links.ts — Generic registration links (email unknown at generation time).
 */

import { sql } from "./db";
import { currentProjectId } from "./current-project";
import { generateSecureToken, buildActionLinkUrl, resolveAuthRedirectUrl } from "./auth-links";
import type { ProjectConfig } from "./project-config";

// In pool mode `sql` routes to a different DB per request, so track per project.
const ensuredProjects = new Set<string>();

export interface SignupLinkRow {
  id: string;
  token: string;
  role: string | null;
  max_uses: number | null;
  used_count: number;
  expires_at: string | null;
  redirect_to: string | null;
  user_metadata: Record<string, unknown>;
  created_at: string;
  revoked_at: string | null;
}

export async function ensureSignupLinksTable(): Promise<void> {
  const projectKey = currentProjectId() || "dedicated";
  if (ensuredProjects.has(projectKey)) return;

  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS system.signup_links (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      token TEXT NOT NULL UNIQUE,
      role TEXT,
      max_uses INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ,
      redirect_to TEXT,
      user_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_signup_links_token ON system.signup_links(token);
  `);

  ensuredProjects.add(projectKey);
}

export async function createSignupLink(
  config: ProjectConfig,
  params: {
    role?: string;
    maxUses?: number | null;
    expiresIn?: number | null;
    redirectTo?: string;
    userMetadata?: Record<string, unknown>;
  }
): Promise<SignupLinkRow & { url: string }> {
  await ensureSignupLinksTable();

  if (params.role) {
    const roleRows = await sql`
      SELECT name FROM system.roles WHERE name = ${params.role} LIMIT 1
    `;
    if (!roleRows[0]) {
      throw new Error(`Rol '${params.role}' no existe en system.roles`);
    }
  }

  const token = generateSecureToken();
  const expiresAt =
    params.expiresIn && params.expiresIn > 0
      ? new Date(Date.now() + params.expiresIn * 1000).toISOString()
      : null;

  const callbackUrl = resolveAuthRedirectUrl(config, params.redirectTo, "/");
  const url = buildActionLinkUrl(callbackUrl, token, "signup_link");

  const [row] = await sql`
    INSERT INTO system.signup_links (
      token, role, max_uses, expires_at, redirect_to, user_metadata
    )
    VALUES (
      ${token},
      ${params.role || null},
      ${params.maxUses ?? null},
      ${expiresAt},
      ${params.redirectTo || null},
      ${JSON.stringify(params.userMetadata || {})}::jsonb
    )
    RETURNING
      id,
      token,
      role,
      max_uses,
      used_count,
      expires_at,
      redirect_to,
      user_metadata,
      created_at,
      revoked_at
    `;

  return {
    ...normalizeSignupLinkRow(row),
    url,
  };
}

function normalizeSignupLinkRow(row: any): SignupLinkRow {
  return {
    id: row.id,
    token: row.token,
    role: row.role,
    max_uses: row.max_uses,
    used_count: row.used_count,
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    redirect_to: row.redirect_to,
    user_metadata:
      typeof row.user_metadata === "string"
        ? JSON.parse(row.user_metadata)
        : row.user_metadata || {},
    created_at: new Date(row.created_at).toISOString(),
    revoked_at: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
  };
}

export async function listSignupLinks(): Promise<SignupLinkRow[]> {
  await ensureSignupLinksTable();
  const rows = await sql`
    SELECT
      id, token, role, max_uses, used_count, expires_at,
      redirect_to, user_metadata, created_at, revoked_at
    FROM system.signup_links
    ORDER BY created_at DESC
  `;
  return rows.map(normalizeSignupLinkRow);
}

export async function revokeSignupLink(linkId: string): Promise<boolean> {
  await ensureSignupLinksTable();
  const rows = await sql`
    UPDATE system.signup_links
    SET revoked_at = NOW()
    WHERE id = ${linkId}::uuid AND revoked_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

export async function getSignupLinkByToken(token: string): Promise<SignupLinkRow | null> {
  await ensureSignupLinksTable();
  const rows = await sql`
    SELECT
      id, token, role, max_uses, used_count, expires_at,
      redirect_to, user_metadata, created_at, revoked_at
    FROM system.signup_links
    WHERE token = ${token}
    LIMIT 1
  `;
  return rows[0] ? normalizeSignupLinkRow(rows[0]) : null;
}

export function validateSignupLinkState(link: SignupLinkRow | null): {
  valid: boolean;
  reason?: string;
  link?: SignupLinkRow;
} {
  if (!link) {
    return { valid: false, reason: "LINK_NOT_FOUND" };
  }
  if (link.revoked_at) {
    return { valid: false, reason: "LINK_REVOKED" };
  }
  if (link.expires_at && new Date(link.expires_at).getTime() <= Date.now()) {
    return { valid: false, reason: "LINK_EXPIRED" };
  }
  if (link.max_uses !== null && link.used_count >= link.max_uses) {
    return { valid: false, reason: "LINK_EXHAUSTED" };
  }
  return { valid: true, link };
}

export async function validateSignupLinkToken(token: string | null | undefined): Promise<{
  valid: boolean;
  reason?: string;
  role?: string | null;
  remaining_uses?: number | null;
}> {
  if (!token?.trim()) {
    return { valid: false, reason: "TOKEN_REQUIRED" };
  }

  const link = await getSignupLinkByToken(token.trim());
  const state = validateSignupLinkState(link);
  if (!state.valid || !state.link) {
    return { valid: false, reason: state.reason };
  }

  const remainingUses =
    state.link.max_uses === null
      ? null
      : Math.max(0, state.link.max_uses - state.link.used_count);

  return {
    valid: true,
    role: state.link.role,
    remaining_uses: remainingUses,
  };
}

export async function consumeSignupLink(linkId: string): Promise<void> {
  await ensureSignupLinksTable();
  await sql`
    UPDATE system.signup_links
    SET used_count = used_count + 1
    WHERE id = ${linkId}::uuid
  `;
}
