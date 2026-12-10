import type { DypaiNodeDefinition, NodeExecutionContext, NodeValidationIssue } from "../types";
import { provisionAuthUser, ProvisioningError } from "../../../core/admin-provisioning";

function sanitizeUserResponse(user: any) {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone || null,
    role: user.role,
    app_metadata: user.app_metadata || {},
    user_metadata: user.user_metadata || {},
    created_at: user.created_at,
    updated_at: user.updated_at,
    email_confirmed_at: user.email_confirmed_at,
    last_sign_in_at: user.last_sign_in_at,
    banned_until: user.banned_until || null,
  };
}

// ── better-auth backing store ────────────────────────────────────────────────
// Auth moved to better-auth (core/auth-service.ts): the user record lives in
// auth."user" of the project DB and there is no GoTrue service deployed, so
// GOTRUE_URL falls back to localhost:9999 and every admin call dies with
// "Unable to connect". These helpers read/write the real table instead.

/** better-auth stores free-form metadata as a JSON string in a text column. */
function parseUserMetadata(raw: unknown): Record<string, any> {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Map an auth."user" row onto the response shape this node has always returned. */
function authUserToResponse(row: any) {
  const metadata = parseUserMetadata(row?.metadata);
  return sanitizeUserResponse({
    id: row?.id,
    email: row?.email,
    role: row?.role,
    // Roles/permissions live in their own column; everything else the app set
    // stays under user_metadata, matching the previous GoTrue split.
    app_metadata: { role: row?.role ?? null },
    user_metadata: { ...metadata, ...(row?.name ? { name: row.name } : {}) },
    created_at: row?.createdAt,
    updated_at: row?.updatedAt,
    email_confirmed_at: row?.emailVerified ? row?.createdAt : null,
    banned_until: row?.banned ? (row?.banExpires ?? null) : null,
  });
}

/**
 * Legacy GoTrue ban durations ("24h", "30m", "876000h" ≈ forever).
 * Returns hours, or null for a permanent ban (no expiry).
 */
export function parseBanDurationHours(duration: unknown): number | null {
  if (!duration || typeof duration !== "string") return null;
  const match = duration.trim().match(/^(\d+(?:\.\d+)?)\s*(h|m|s)?$/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (match[2] || "h").toLowerCase();
  const hours = unit === "h" ? value : unit === "m" ? value / 60 : value / 3600;
  // The old sentinel for "permanent" (100 years) — keep it expiry-less.
  return hours >= 876000 ? null : hours;
}

async function fetchAuthUser(ctx: NodeExecutionContext, userId: string) {
  const rows = await ctx.sql`
    SELECT id, email, name, role, metadata, "emailVerified",
           "createdAt", "updatedAt", banned, "banReason", "banExpires"
    FROM auth."user"
    WHERE id = ${userId}
    LIMIT 1
  `;
  const row = (rows as any[])[0];
  if (!row) throw new Error(`User not found: ${userId}`);
  return row;
}

export const DypaiAuthNode = {
  type: "dypai_auth",
  displayName: "DYPAI Auth",
  description: "Manage Better Auth users: administrative account creation, get info, update metadata, assign roles, ban/unban.",
  icon: "lucide:users",
  color: "#8b5cf6",
  version: "0.2.0",
  category: "Auth",
  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create User (Admin)", value: "create_user" },
        { name: "Get Current User", value: "get_current_user" },
        { name: "Get User by ID", value: "get_user" },
        { name: "Update User Metadata", value: "update_metadata" },
        { name: "Update App Metadata", value: "update_app_metadata" },
        { name: "Assign Role", value: "assign_role" },
        { name: "Ban User", value: "ban_user" },
        { name: "Unban User", value: "unban_user" },
      ],
      required: true,
    },
    {
      name: "email", displayName: "Email", type: "string", required: true,
      description: "Email for the new account.",
      displayOptions: { show: { operation: ["create_user"] } },
    },
    {
      name: "password", displayName: "Password", type: "string", required: true,
      description: "Transient password. Never store in workflow source; bind an input reference. Traces redact this field.",
      typeOptions: { password: true },
      displayOptions: { show: { operation: ["create_user"] } },
    },
    {
      name: "name", displayName: "Name", type: "string", required: true,
      description: "Display name for the new account.",
      displayOptions: { show: { operation: ["create_user"] } },
    },
    {
      name: "idempotency_key", displayName: "Idempotency Key", type: "string", required: true,
      description: "Stable key (8-200 letters, digits, _, ., :, -) for one account creation. Reuse on retries; never use the password.",
      displayOptions: { show: { operation: ["create_user"] } },
    },
    {
      name: "user_id",
      displayName: "User ID",
      type: "string",
      description: "Auth user ID (TEXT alphanumeric from auth.\"user\".id, not a UUID). Use ${current_user_id} for the authenticated user.",
      displayOptions: { show: { operation: ["get_user", "update_metadata", "update_app_metadata", "assign_role", "ban_user", "unban_user"] } },
      required: true,
    },
    {
      name: "metadata",
      displayName: "Metadata",
      type: "json",
      description: "Key-value pairs to set on user_metadata. Merges with existing values.",
      displayOptions: { show: { operation: ["update_metadata"] } },
    },
    {
      name: "app_metadata",
      displayName: "App Metadata",
      type: "json",
      description: "Key-value pairs to set on app_metadata. Use for plan, role, limits, feature flags. Merges with existing values.",
      displayOptions: { show: { operation: ["update_app_metadata"] } },
    },
    {
      name: "role",
      displayName: "Role",
      type: "string",
      description: "Role name to assign (e.g., admin, editor, member).",
      displayOptions: { show: { operation: ["assign_role", "create_user"] } },
      required: true,
    },
    {
      name: "ban_duration",
      displayName: "Ban Duration",
      type: "string",
      default: "876000h",
      description: "Duration of the ban (e.g., '24h', '7d', '876000h' for ~100 years). Default: permanent.",
      displayOptions: { show: { operation: ["ban_user"] } },
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, user_id, metadata, app_metadata, role } = params;

    const needsUserId = ["get_user", "update_metadata", "update_app_metadata", "assign_role", "ban_user", "unban_user"];
    if (needsUserId.includes(operation)) {
      const hasPlaceholder = typeof user_id === "string" && user_id.includes("${");
      if (!user_id && !hasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'User ID' is required for this operation." });
      }
    }

    if (operation === "update_metadata") {
      const hasPlaceholder = typeof metadata === "string" && metadata.includes("${");
      if (!metadata && !hasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Metadata' is required. Provide key-value pairs to update." });
      }
    }

    if (operation === "update_app_metadata") {
      const hasPlaceholder = typeof app_metadata === "string" && app_metadata.includes("${");
      if (!app_metadata && !hasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'App Metadata' is required. Provide key-value pairs to update." });
      }
    }

    if (operation === "assign_role" || operation === "create_user") {
      const hasPlaceholder = typeof role === "string" && role.includes("${");
      if (!role && !hasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Role' is required." });
      }
    }

    if (operation === "create_user") {
      for (const field of ["email", "password", "name", "idempotency_key"]) {
        if (typeof params[field] !== "string" || !params[field].trim()) {
          issues.push({ error: "parameter_missing", detail: `'${field}' is required for create_user.` });
        }
      }
    }
    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, user_id, metadata, app_metadata, role, ban_duration } = ctx.input;

    switch (operation) {
      case "create_user": {
        // currentUser is installed by the authenticated trigger, never input.
        const actorId = ctx.context.currentUser?.id;
        const identity = ctx.context.currentUser;
        // Admin-debug is service-role authenticated and installs endpoint_name
        // outside workflow input. Native-only tests have no Compute artifact.
        const endpoint = identity?.artifact_endpoint_id ||
          (identity?.trigger_source === "debug" && identity?.endpoint_name !== "admin-debug"
            ? identity?.endpoint_name : undefined);
        const stepId = ctx.step?.id;
        ctx.context.trackCredentialValues({ password: ctx.input.password });
        if (!actorId || actorId === "anonymous") throw new ProvisioningError("AUTH_PROVISIONING_FORBIDDEN", 403);
        if (!endpoint || !stepId) throw new ProvisioningError("AUTH_PROVISIONING_SCOPE_REQUIRED", 400);
        if (!ctx.input.idempotency_key) throw new ProvisioningError("AUTH_PROVISIONING_IDEMPOTENCY_REQUIRED", 400);
        return provisionAuthUser(ctx.sql, { kind: "user", userId: actorId }, {
          email: ctx.input.email, password: ctx.input.password, name: ctx.input.name,
          role: ctx.input.role, idempotencyKey: ctx.input.idempotency_key,
        }, JSON.stringify(["flow", endpoint, stepId]));
      }

      case "get_current_user": {
        const currentUserId = ctx.context.currentUser?.id;
        if (!currentUserId || currentUserId === "anonymous") {
          throw new Error("No authenticated user in this context. This operation requires a JWT-authenticated request.");
        }
        return authUserToResponse(await fetchAuthUser(ctx, String(currentUserId)));
      }

      case "get_user": {
        return authUserToResponse(await fetchAuthUser(ctx, String(user_id)));
      }

      case "update_metadata": {
        const metaObj = typeof metadata === "string" ? JSON.parse(metadata) : metadata;
        const current = await fetchAuthUser(ctx, String(user_id));
        const merged = { ...parseUserMetadata(current.metadata), ...(metaObj || {}) };
        const [row] = await ctx.sql`
          UPDATE auth."user"
          SET metadata = ${JSON.stringify(merged)}, "updatedAt" = NOW()
          WHERE id = ${user_id}
          RETURNING id, email, name, role, metadata, "emailVerified",
                    "createdAt", "updatedAt", banned, "banReason", "banExpires"
        ` as any[];
        return authUserToResponse(row);
      }

      case "update_app_metadata": {
        // app_metadata only ever carried the role in this node's contract.
        const appMetaObj = typeof app_metadata === "string" ? JSON.parse(app_metadata) : app_metadata;
        const nextRole = appMetaObj?.role;
        if (nextRole === undefined) {
          throw new Error("update_app_metadata requires app_metadata.role — other keys belong in user_metadata.");
        }
        const [row] = await ctx.sql`
          UPDATE auth."user"
          SET role = ${nextRole}, "updatedAt" = NOW()
          WHERE id = ${user_id}
          RETURNING id, email, name, role, metadata, "emailVerified",
                    "createdAt", "updatedAt", banned, "banReason", "banExpires"
        ` as any[];
        if (!row) throw new Error(`User not found: ${user_id}`);
        return authUserToResponse(row);
      }

      case "assign_role": {
        const [row] = await ctx.sql`
          UPDATE auth."user"
          SET role = ${role}, "updatedAt" = NOW()
          WHERE id = ${user_id}
          RETURNING id, email, name, role, metadata, "emailVerified",
                    "createdAt", "updatedAt", banned, "banReason", "banExpires"
        ` as any[];
        if (!row) throw new Error(`User not found: ${user_id}`);
        return authUserToResponse(row);
      }

      case "ban_user": {
        // better-auth models a ban as banned + optional banExpires. The legacy
        // GoTrue contract took a duration string ("24h"); "876000h" was its
        // stand-in for permanent, which maps to no expiry at all.
        const hours = parseBanDurationHours(ban_duration);
        const [row] = await ctx.sql`
          UPDATE auth."user"
          SET banned = TRUE,
              "banExpires" = ${hours === null ? null : new Date(Date.now() + hours * 3600_000)},
              "updatedAt" = NOW()
          WHERE id = ${user_id}
          RETURNING id, email, name, role, metadata, "emailVerified",
                    "createdAt", "updatedAt", banned, "banReason", "banExpires"
        ` as any[];
        if (!row) throw new Error(`User not found: ${user_id}`);
        return authUserToResponse(row);
      }

      case "unban_user": {
        const [row] = await ctx.sql`
          UPDATE auth."user"
          SET banned = FALSE, "banExpires" = NULL, "banReason" = NULL, "updatedAt" = NOW()
          WHERE id = ${user_id}
          RETURNING id, email, name, role, metadata, "emailVerified",
                    "createdAt", "updatedAt", banned, "banReason", "banExpires"
        ` as any[];
        if (!row) throw new Error(`User not found: ${user_id}`);
        return authUserToResponse(row);
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },
} satisfies DypaiNodeDefinition;
