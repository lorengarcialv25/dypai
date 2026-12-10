import { sql } from "../core/db";

export const IDENTITY_NOT_FOUND = "identity_not_found";

export class DebugIdentityNotFoundError extends Error {
  readonly errorCategory = IDENTITY_NOT_FOUND;

  constructor(email: string) {
    super(`No app user found for email: ${email}`);
    this.name = "DebugIdentityNotFoundError";
  }
}

export type DebugIdentity = {
  id: string;
  email?: string | null;
  role: string;
  endpoint_name?: string;
  app_role?: string | null;
  metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeIdentity(raw: Record<string, unknown>): DebugIdentity {
  const id = nonEmptyString(raw.id);
  if (!id) {
    throw new Error("impersonated_user.id is required when provided");
  }
  const role = nonEmptyString(raw.role) || "authenticated";
  return {
    id,
    email: nonEmptyString(raw.email),
    role,
    ...(nonEmptyString(raw.endpoint_name) ? { endpoint_name: nonEmptyString(raw.endpoint_name)! } : {}),
    ...(nonEmptyString(raw.app_role) ? { app_role: nonEmptyString(raw.app_role) } : {}),
    ...(asRecord(raw.metadata) ? { metadata: asRecord(raw.metadata)! } : {}),
    ...(asRecord(raw.app_metadata) ? { app_metadata: asRecord(raw.app_metadata)! } : {}),
  };
}

type AuthUserRow = {
  id?: string | number | null;
  email?: string | null;
  role?: string | null;
  metadata?: unknown;
  app_metadata?: unknown;
};

function isMissingRelationError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  if (code === "42P01" || code === "3F000") return true;
  const message = typeof candidate?.message === "string" ? candidate.message.toLowerCase() : "";
  return message.includes("does not exist") && message.includes("auth.");
}

function identityFromRow(row: AuthUserRow | undefined, fallbackEmail: string): DebugIdentity | null {
  if (!row?.id) return null;
  const metadata = asRecord(row.metadata);
  const appMetadata = asRecord(row.app_metadata);
  return {
    id: String(row.id),
    email: row.email ?? fallbackEmail,
    role: nonEmptyString(row.role) || "authenticated",
    ...(metadata ? { metadata } : {}),
    ...(appMetadata ? { app_metadata: appMetadata } : {}),
  };
}

async function lookupBetterAuthUser(email: string): Promise<DebugIdentity | null> {
  const rows = await sql`
    SELECT u.id, u.email, u.role, u.metadata
    FROM auth."user" u
    WHERE lower(u.email) = lower(${email})
    LIMIT 1
  `;
  return identityFromRow(rows[0] as AuthUserRow | undefined, email);
}

async function lookupLegacyAuthUser(email: string): Promise<DebugIdentity | null> {
  const rows = await sql`
    SELECT
      u.id::text AS id,
      u.email,
      COALESCE(
        NULLIF(u.raw_app_meta_data->>'role', ''),
        NULLIF(u.raw_user_meta_data->>'role', ''),
        'authenticated'
      ) AS role,
      u.raw_user_meta_data AS metadata,
      u.raw_app_meta_data AS app_metadata
    FROM auth.users u
    WHERE lower(u.email) = lower(${email})
    LIMIT 1
  `;
  return identityFromRow(rows[0] as AuthUserRow | undefined, email);
}

/**
 * Resolve impersonated_user for /admin/workflow/debug (service_role only).
 * - Explicit id -> pass through (MCP test-run, channels).
 * - Email without id -> lookup auth."user" first, then legacy auth.users.
 * - Neither -> null (caller uses admin default).
 */
export async function resolveDebugIdentity(
  impersonatedUser: unknown,
): Promise<DebugIdentity | null> {
  const raw = asRecord(impersonatedUser);
  if (!raw) return null;

  const explicitId = nonEmptyString(raw.id);
  if (explicitId) {
    return normalizeIdentity(raw);
  }

  const email = nonEmptyString(raw.email);
  if (!email) {
    return null;
  }

  let betterAuthIdentity: DebugIdentity | null = null;
  try {
    betterAuthIdentity = await lookupBetterAuthUser(email);
  } catch (error) {
    if (!isMissingRelationError(error)) {
      throw error;
    }
  }

  if (betterAuthIdentity) return betterAuthIdentity;

  try {
    const legacyIdentity = await lookupLegacyAuthUser(email);
    if (legacyIdentity) return legacyIdentity;
  } catch (error) {
    if (!isMissingRelationError(error)) {
      throw error;
    }
  }

  throw new DebugIdentityNotFoundError(email);
}
