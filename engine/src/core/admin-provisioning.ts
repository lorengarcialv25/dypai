/** Administrative provisioning shared by HTTP and Flow. No public signup or internal HTTP. */
import type { Sql } from "postgres";
import { createHash } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { z } from "zod";

export type ProvisioningPrincipal = { kind: "user"; userId: string } | { kind: "service" };
export class ProvisioningError extends Error {
  constructor(public readonly code: string, public readonly status: 400 | 403 | 409 | 503) {
    super(code);
    this.name = "ProvisioningError";
  }
}
const schema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  password: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(256),
  role: z.string().trim().min(1).max(128),
  emailVerified: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,200}$/).optional(),
});
export type ProvisioningInput = z.input<typeof schema>;

function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

/** SQL client MUST be the project-scoped client, never the control plane database. */
export async function provisionAuthUser(
  sql: Sql,
  principal: ProvisioningPrincipal,
  input: ProvisioningInput,
  scope: string,
) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ProvisioningError("AUTH_PROVISIONING_INVALID_INPUT", 400);
  const data = parsed.data;
  if (!scope || scope.length > 512) throw new ProvisioningError("AUTH_PROVISIONING_SCOPE_REQUIRED", 400);
  if (principal.kind !== "service" && (principal.kind !== "user" || !principal.userId || principal.userId === "anonymous")) {
    throw new ProvisioningError("AUTH_PROVISIONING_FORBIDDEN", 403);
  }
  // A password is NEVER copied into the receipt or a fast hash. Replays verify
  // against the existing Better Auth credential, without resetting it.
  const requestHash = digest({ email: data.email, name: data.name, role: data.role,
    emailVerified: data.emailVerified, metadata: data.metadata });
  const requestKey = data.idempotencyKey ? digest({ principal, scope, key: data.idempotencyKey }) : null;
  try {
    return await sql.begin(async tx => {
      // Re-check current DB permissions on every attempt, including replays.
      // Never trust a role supplied in the workflow body or stale JWT role.
      if (principal.kind === "user") {
        const [actor] = await tx`
          SELECT u.id FROM auth."user" u JOIN system.roles r ON r.name = u.role
          WHERE u.id = ${principal.userId} AND COALESCE(u.banned, FALSE) = FALSE
            AND r.permissions->>'manage_users' = 'true'
          FOR SHARE OF u, r
        `;
        if (!actor) throw new ProvisioningError("AUTH_PROVISIONING_FORBIDDEN", 403);
      }
      const [policy] = await tx`SELECT password_min_length FROM system.auth_config WHERE id = 'default'`;
      const minLength = Math.max(6, Number(policy?.password_min_length ?? 8));
      if (data.password.length < minLength) throw new ProvisioningError("AUTH_PROVISIONING_PASSWORD_POLICY", 400);
      const [role] = await tx`SELECT name FROM system.roles WHERE name = ${data.role} FOR SHARE`;
      if (!role) throw new ProvisioningError("AUTH_PROVISIONING_ROLE_NOT_FOUND", 400);

      if (requestKey) {
        const [ready] = await tx`SELECT to_regclass('system.auth_provisioning_requests') AS relation`;
        if (!ready?.relation) throw new ProvisioningError("AUTH_PROVISIONING_SCHEMA_REQUIRED", 503);
        // Same operation is serialized across processes; email lock below also
        // covers different keys racing to create the same normalized email.
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`auth-provision:${requestKey}`}, 0))`;
        const [receipt] = await tx`SELECT user_id, request_hash FROM system.auth_provisioning_requests WHERE request_key = ${requestKey}`;
        if (receipt) {
          if (receipt.request_hash !== requestHash) throw new ProvisioningError("AUTH_PROVISIONING_IDEMPOTENCY_CONFLICT", 409);
          const [user] = await tx`
            SELECT u.id, u.email, u.name, u.role, a.password
            FROM auth."user" u JOIN auth.account a ON a."userId" = u.id AND a."providerId" = 'credential'
            WHERE u.id = ${receipt.user_id}
          `;
          if (!user) throw new ProvisioningError("AUTH_PROVISIONING_USER_UNAVAILABLE", 409);
          if (user.email !== data.email || user.role !== data.role ||
              !await verifyPassword({ hash: user.password, password: data.password })) {
            throw new ProvisioningError("AUTH_PROVISIONING_IDEMPOTENCY_CONFLICT", 409);
          }
          return { id: user.id as string, user_id: user.id as string, email: user.email as string,
            name: user.name as string, role: user.role as string, created: false, replayed: true };
        }
      }
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`auth-email:${data.email}`}, 0))`;
      const [existing] = await tx`SELECT id FROM auth."user" WHERE lower(email) = ${data.email} LIMIT 1`;
      if (existing) throw new ProvisioningError("AUTH_PROVISIONING_EMAIL_EXISTS", 409);
      const passwordHash = await hashPassword(data.password);
      const id = crypto.randomUUID();
      await tx`
        INSERT INTO auth."user" (id, name, email, "emailVerified", role, metadata, "createdAt", "updatedAt")
        VALUES (${id}, ${data.name}, ${data.email}, ${data.emailVerified}, ${data.role},
          ${JSON.stringify(data.metadata)}, NOW(), NOW())
      `;
      await tx`
        INSERT INTO auth.account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
        VALUES (${crypto.randomUUID()}, ${id}, 'credential', ${id}, ${passwordHash}, NOW(), NOW())
      `;
      if (requestKey) {
        await tx`
          INSERT INTO system.auth_provisioning_requests (request_key, request_hash, user_id)
          VALUES (${requestKey}, ${requestHash}, ${id})
        `;
      }
      return { id, user_id: id, email: data.email, name: data.name, role: data.role, created: true, replayed: false };
    });
  } catch (error: any) {
    if (error instanceof ProvisioningError) throw error;
    // PostgreSQL errors can contain email/password values in detail/query.
    // Expose only fixed codes; transaction rollback also removes the user.
    if (error?.code === "23505") throw new ProvisioningError("AUTH_PROVISIONING_EMAIL_EXISTS", 409);
    throw new ProvisioningError("AUTH_PROVISIONING_UNAVAILABLE", 503);
  }
}
