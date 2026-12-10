import { databaseInfrastructureCause } from "../core/database-infrastructure-error";
import { Hono } from "hono";
import { z } from "zod";
import { hashPassword as hashBetterAuthPassword } from "better-auth/crypto";
import { provisionAuthUser, ProvisioningError, type ProvisioningPrincipal } from "../core/admin-provisioning";
import { metricsSql, sql, requestConfigStorage } from "../core/db";
import { getSettings } from "../core/config";
import { currentProjectId, isDraftMode } from "../core/current-project";
import { validateToken, isServiceRoleToken, requireServiceRole, invalidateBannedCache } from "../core/security";
import { generateAuthActionLink } from "../core/auth-links";
import { sendUserInviteEmail, invalidateAuthInstance } from "../core/auth-service";
import {
  createSignupLink,
  listSignupLinks,
  revokeSignupLink,
} from "../core/signup-links";
import { getWorkerPoolStats, getQueueStats, resetWorkerCircuitBreaker, submitJobAndWaitDirect } from "../workers/dispatcher";
import { logger } from "../core/logger";
import { getCacheStats, invalidateEndpointCache, invalidateWorkflowCache } from "../core/cache";
import { getWorkflowValidationStatusCode, validateWorkflowCode } from "../workflow/validation/workflowValidator";
import { StorageClient } from "../core/storage";
import { debugEventBus } from "../core/debugEventBus";
import {
  DebugIdentityNotFoundError,
  IDENTITY_NOT_FOUND,
  resolveDebugIdentity,
} from "./resolveDebugIdentity";
import {
  bindDebugComputeIdentity,
  COMPUTE_IDENTITY_ERROR,
  DebugComputeIdentityError,
} from "./debug-compute-identity";
import { resolveEndpointByNameOrIdWithDrafts } from "../core/draft-overlay";
import { buildTriggerIdentity } from "../workflow/execution-identity";

import { executePublishedOperation, OperableError } from "./operable-execution";
import { ENDPOINT_BINDING_SQL } from "./endpointBinding";

const admin = new Hono<{ Variables: { adminPrincipal: ProvisioningPrincipal } }>();
const settings = getSettings();

admin.post("/operable/execute", async (c) => {
  if (process.env.DYBOT_OPERATOR_V1_ENABLED !== "true") return c.json({ error: "disabled" }, 404);
  try { requireServiceRole(c.req.header("Authorization")); }
  catch { return c.json({ error: "unauthorized" }, 401); }
  if (isDraftMode()) return c.json({ error: "draft_not_supported" }, 422);
  try {
    const projectConfig = requestConfigStorage.getStore();
    return c.json(await executePublishedOperation(await c.req.json(), {
      projectId: currentProjectId(),
      loadEndpoint: async id => (await sql.unsafe(
        `SELECT e.*, ${ENDPOINT_BINDING_SQL} AS binding FROM system.endpoints e WHERE e.id = $1::uuid`, [id]))[0],
      resolveActor: async email => (await sql`SELECT id,email,role,metadata,
        COALESCE((to_jsonb(u)->>'banned')::boolean,false)
          AND (to_jsonb(u)->>'banExpires' IS NULL OR (to_jsonb(u)->>'banExpires')::timestamptz > now()) AS banned
        FROM auth."user" u WHERE lower(email)=lower(${email}) LIMIT 1`)[0],
      run: job => submitJobAndWaitDirect({ ...job, ...(projectConfig ? {
        projectConfig, projectDatabaseUrl: projectConfig.database_url,
      } : {}) }),
    }));
  } catch (error) {
    if (error instanceof OperableError) return c.json({ ok: false, code: error.code }, error.status as any);
    if (error instanceof DebugIdentityNotFoundError) return c.json({ ok: false, code: "identity_not_found" }, 403);
    logger.error("Published operation failed", error);
    return c.json({ ok: false, code: "execution_outcome_unknown" }, 500);
  }
});

function parseBooleanFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
  }
  return false;
}

// Schemas - Corregido z.record para aceptar 2 argumentos
const UserCreateSchema = z.object({
  email: z.string().email(),
  password: z.string(),
  email_confirm: z.boolean().default(true),
  user_metadata: z.record(z.string(), z.any()).optional(),
  app_metadata: z.record(z.string(), z.any()).optional(),
});

// Nullish: the control-plane proxy serializes missing optionals as JSON null.
const GenerateLinkSchema = z.object({
  email: z.string().email(),
  type: z.enum(["invite", "recovery"]).default("invite"),
  redirect_to: z.string().nullish(),
  expires_in: z.number().int().positive().nullish(),
  role: z.string().nullish(),
});

const CreateSignupLinkSchema = z.object({
  role: z.string().nullish(),
  max_uses: z.number().int().positive().nullish(),
  expires_in: z.number().int().positive().nullish(),
  redirect_to: z.string().nullish(),
  user_metadata: z.record(z.string(), z.any()).nullish(),
});

const UserInviteSchema = z.object({
  email: z.string().email(),
  role: z.string().nullish(),
  redirect_to: z.string().nullish(),
});

const BanUserSchema = z.object({
  reason: z.string().nullish(),
  expires_at: z.string().nullish(),
});

const RoleUpdateSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  permissions: z.record(z.string(), z.any()).optional(),
});

const ADMIN_USER_SELECT_COLUMNS = `
  u.id,
  u.email,
  NULL::text as phone,
  u.role,
  jsonb_build_object('role', u.role) as app_metadata,
  COALESCE(NULLIF(u.metadata, '')::jsonb, '{}'::jsonb) as user_metadata,
  u."createdAt" as created_at,
  u."updatedAt" as updated_at,
  CASE WHEN u."emailVerified" THEN u."updatedAt" ELSE NULL END as confirmed_at,
  CASE WHEN u."emailVerified" THEN u."updatedAt" ELSE NULL END as email_confirmed_at,
  (SELECT MAX(s."createdAt") FROM auth.session s WHERE s."userId" = u.id) as last_sign_in_at,
  false as is_sso_user,
  u.banned,
  u."banReason" as ban_reason,
  u."banExpires" as banned_until
`;

const USER_SORT_COLUMNS: Record<string, string> = {
  created_at: 'u."createdAt"',
  updated_at: 'u."updatedAt"',
  email: "u.email",
  name: "u.name",
  role: "u.role",
};

async function ensureRoleExists(roleName: string | undefined) {
  if (!roleName) return;
  const [role] = await sql`SELECT name FROM system.roles WHERE name = ${roleName} LIMIT 1`;
  if (!role) {
    throw new Error(`Rol '${roleName}' no existe en system.roles`);
  }
}

function adminUserSelect(whereSql: any) {
  return sql`
    SELECT
      u.id,
      u.email,
      NULL::text as phone,
      u.role,
      jsonb_build_object('role', u.role) as app_metadata,
      COALESCE(NULLIF(u.metadata, '')::jsonb, '{}'::jsonb) as user_metadata,
      u."createdAt" as created_at,
      u."updatedAt" as updated_at,
      CASE WHEN u."emailVerified" THEN u."updatedAt" ELSE NULL END as confirmed_at,
      CASE WHEN u."emailVerified" THEN u."updatedAt" ELSE NULL END as email_confirmed_at,
      (SELECT MAX(s."createdAt") FROM auth.session s WHERE s."userId" = u.id) as last_sign_in_at,
      false as is_sso_user,
      u.banned,
      u."banReason" as ban_reason,
      u."banExpires" as banned_until
    FROM auth."user" u
    ${whereSql}
  `;
}

const UserUpdateSchema = z.object({
  email: z.string().email().optional(),
  password: z.string().optional(),
  email_confirm: z.boolean().optional(),
  user_metadata: z.record(z.string(), z.any()).optional(),
  app_metadata: z.record(z.string(), z.any()).optional(),
});

const RoleCreateSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  permissions: z.record(z.string(), z.any()).optional(),
});

// Middlewares de Admin

/**
 * Middleware de permisos granulares basado en `permissions` JSONB de system.roles.
 * Verifica que el rol del usuario tenga el permiso especificado.
 */
const requirePermission = (permission: string) => async (c: any, next: any) => {
  try {
    const authHeader = c.req.header("Authorization");

    // service_role siempre pasa
    if (isServiceRoleToken(authHeader)) {
      c.set("adminPrincipal", { kind: "service" });
      return await next();
    }

    // Validar JWT
    const payload = await validateToken(authHeader);
    const roleName = payload.app_metadata?.role;

    if (!roleName) {
      return c.json({ error: "Usuario sin rol asignado." }, 403);
    }

    // Consultar permisos del rol en system.roles
    const [role] = await sql`
      SELECT permissions FROM system.roles
      WHERE name = ${roleName}
      LIMIT 1
    `;

    if (!role?.permissions?.[permission]) {
      return c.json({ error: `Permiso '${permission}' requerido.` }, 403);
    }

    c.set("adminPrincipal", { kind: "user", userId: payload.sub });
    await next();
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }
};

/** Alias retrocompatible para rutas que requieren gestión de usuarios */
const requireAdminUser = requirePermission("manage_users");

const requireServiceRoleOnly = async (c: any, next: any) => {
  try {
    requireServiceRole(c.req.header("Authorization"));
    await next();
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }
};

// Endpoints

// ============================================================================
// [STORAGE ADMIN] Proxy interno a Storage API
// ============================================================================
admin.use("/storage/*", requireServiceRoleOnly);

admin.get("/storage/buckets", async (c) => {
  try {
    const storage = new StorageClient();
    const result = await storage.listBuckets();
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.post("/storage/buckets", async (c) => {
  try {
    const body = await c.req.json();
    const name = body?.name as string | undefined;
    const isPublic = Boolean(body?.public);
    if (!name) return c.json({ error: "Missing name" }, 400);

    const provider = "r2";
    const publicBucket = process.env.CLOUDFLARE_R2_PUBLIC_BUCKET || "dypai-public-storage";
    const privateBucket = process.env.CLOUDFLARE_R2_PRIVATE_BUCKET || "dypai-storage";
    const providerBucket = isPublic ? publicBucket : privateBucket;

    const [row] = await sql`
      INSERT INTO storage.buckets (name, public, provider, provider_bucket, created_by)
      VALUES (${name}, ${isPublic}, ${provider}, ${providerBucket}, NULL)
      RETURNING id, name, public, provider, provider_bucket, created_by, created_at
    `;

    return c.json(row);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.get("/storage/buckets/:id", async (c) => {
  try {
    const storage = new StorageClient();
    const result = await storage.getBucket(c.req.param("id"));
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.delete("/storage/buckets/:id", async (c) => {
  try {
    const storage = new StorageClient();
    const result = await storage.deleteBucket(c.req.param("id"));
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.get("/storage/objects", async (c) => {
  try {
    const storage = new StorageClient();
    const bucket = c.req.query("bucket");
    if (!bucket) return c.json({ error: "Missing bucket" }, 400);
    const prefix = c.req.query("prefix") || undefined;
    const limit = parseInt(c.req.query("limit") || "20");
    const offset = parseInt(c.req.query("offset") || "0");
    const result = await storage.listObjects(bucket, prefix, limit, offset);
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.get("/storage/objects/folders", async (c) => {
  try {
    const storage = new StorageClient();
    const bucket = c.req.query("bucket");
    if (!bucket) return c.json({ error: "Missing bucket" }, 400);
    const prefix = c.req.query("prefix") || undefined;
    const limit = parseInt(c.req.query("limit") || "100");
    const offset = parseInt(c.req.query("offset") || "0");
    const result = await storage.listFolders(bucket, prefix, limit, offset);
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.post("/storage/objects/list-v2", async (c) => {
  try {
    const storage = new StorageClient();
    const payload = await c.req.json();
    const result = await storage.listObjectsV2(payload);
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.get("/storage/objects/info", async (c) => {
  try {
    const storage = new StorageClient();
    const bucket = c.req.query("bucket");
    const name = c.req.query("name");
    if (!bucket || !name) return c.json({ error: "Missing bucket or name" }, 400);
    const result = await storage.getObjectInfo(bucket, name);
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.delete("/storage/objects", async (c) => {
  try {
    const storage = new StorageClient();
    const bucket = c.req.query("bucket");
    const name = c.req.query("name");
    if (!bucket || !name) return c.json({ error: "Missing bucket or name" }, 400);
    const result = await storage.deleteObject(bucket, name);
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.post("/storage/objects/sign-upload", async (c) => {
  try {
    const storage = new StorageClient();
    const payload = await c.req.json();
    const result = await storage.signUpload(
      payload.bucket,
      payload.filename,
      payload.content_type,
      payload.size_bytes,
      payload.prefix
    );
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.post("/storage/objects/verify-upload", async (c) => {
  try {
    const storage = new StorageClient();
    const payload = await c.req.json();
    const result = await storage.verifyUpload(
      payload.bucket,
      payload.file_path,
      payload.original_filename,
      payload.content_type,
      payload.size_bytes,
      payload.prefix
    );
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.post("/storage/objects/sign-download", async (c) => {
  try {
    const storage = new StorageClient();
    const payload = await c.req.json();
    const result = await storage.signDownload(
      payload.bucket,
      payload.name,
      payload.expires_minutes ?? 15,
      payload.download ?? false
    );
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [DEBUG] Ejecutar workflow de prueba (Proxy desde Control Plane)
admin.post("/workflow/debug", async (c) => {
  const authHeader = c.req.header("Authorization");
  try {
    requireServiceRole(authHeader);
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }

  try {
    const payload = await c.req.json();
    const { workflow_code, data, impersonated_user, stop_at_node } = payload;
    const draftMode = isDraftMode() || parseBooleanFlag(payload.draft_mode) || parseBooleanFlag(payload.draftMode);
    logger.info("[AdminDebug] Running workflow debug", {
      projectId: currentProjectId(),
      draftMode,
      headerDraftMode: c.req.header("X-Draft-Mode") || null,
      payloadDraftMode: payload.draft_mode ?? payload.draftMode ?? null,
    });

    if (!workflow_code) {
      return c.json({ error: "Falta workflow_code" }, 400);
    }

    const projectId = currentProjectId();
    const requestedEndpointName = typeof payload.endpoint_name === "string"
      ? payload.endpoint_name.trim()
      : "";
    const { computeIdentity, workflowId, endpointName } = await bindDebugComputeIdentity({
      workflow: workflow_code,
      projectId,
      requestedEndpointName,
      loadRegistry: async (hashes) =>
        await sql`
          SELECT artifact_hash, status, manifest
          FROM system.compute_artifacts
          WHERE artifact_hash = ANY(${hashes})
        ` as { artifact_hash: string; status: string; manifest: unknown }[],
      resolveEndpoint: async (name) => {
        // Ownership comes from the artifact registry. A live/draft endpoint
        // row is optional: first-build tests run before the HTTP route exists.
        if (draftMode) {
          return await resolveEndpointByNameOrIdWithDrafts(name);
        }
        const [endpoint] = await sql`
          SELECT id::text AS id
          FROM system.endpoints
          WHERE name = ${name}
          LIMIT 1
        `;
        return endpoint ?? null;
      },
    });
    const resolvedIdentity = await resolveDebugIdentity(impersonated_user);
    const baseIdentity = resolvedIdentity || {
      id: "00000000-0000-0000-0000-000000000000",
      role: "admin",
    };
    // When Compute bindings are present, ownership comes from the registry via
    // the shared constructor. Without them admin-debug has no artifact to match.
    const debugIdentity = computeIdentity?.endpointName
      ? buildTriggerIdentity({
        base: baseIdentity as Record<string, unknown>,
        artifactEndpointId: computeIdentity.endpointName,
        endpointName,
        triggerSource: "debug",
        workflowId: workflowId || undefined,
      })
      : {
        ...baseIdentity,
        endpoint_name: endpointName,
        trigger_source: "debug",
        ...(workflowId ? { workflow_id: workflowId } : {}),
      };

    // Ejecutar via workers para que los módulos se liberen cuando el worker muera
    const result = await submitJobAndWaitDirect({
      endpointName,
      workflow: workflow_code,
      workflowId,
      data: data || {},
      identity: debugIdentity,
      projectId,
      draftMode,
      priority: 1, // Alta prioridad para debug
      executionOptions: {
        debug: true,
        stop_at_node: stop_at_node || undefined,
      },
    });

    return c.json(result);
  } catch (error: any) {
    if (error instanceof DebugIdentityNotFoundError) {
      return c.json(
        {
          error: error.message,
          error_category: IDENTITY_NOT_FOUND,
        },
        422,
      );
    }
    if (error instanceof DebugComputeIdentityError) {
      return c.json(
        {
          error: error.message,
          error_category: COMPUTE_IDENTITY_ERROR,
        },
        422,
      );
    }
    logger.error("Error in /admin/workflow/debug", error);
    const infrastructure = databaseInfrastructureCause(error?.cause);
    if (infrastructure) return c.json({
      error: error.message, code: infrastructure.code, error_category: "infrastructure",
      cause: infrastructure, retryable: false,
      fix_hint: "Check platform database connection capacity and pool health. Do not recompile or automatically replay this workflow.",
    }, 503);
    // Enrich the error so the agent gets an actionable fix_hint even when the
    // failure happens BEFORE per-node trace events fire (validation, planning,
    // SQL prep, etc.). Pass-through if no pattern matches.
    const { enrichEngineError } = await import("../workflow/error-enrichment");
    const enriched = enrichEngineError(error?.message);
    return c.json({
      error: error.message,
      ...(enriched.fix_hint ? { fix_hint: enriched.fix_hint } : {}),
      ...(enriched.category ? { error_category: enriched.category } : {}),
    }, 500);
  }
});

// ============================================================================
// [USERS] CRUD de usuarios (better-auth: auth."user" + auth.account)
// ============================================================================

// GET /users - Listar usuarios con paginación, búsqueda y orden
admin.get("/users", requirePermission("manage_users"), async (c) => {
  try {
    const page = parseInt(c.req.query("page") || "1", 10);
    const perPage = parseInt(c.req.query("per_page") || c.req.query("limit") || "50", 10);
    const limit = Math.min(parseInt(c.req.query("limit") || String(perPage), 10), 1000);
    const offset = c.req.query("offset") != null
      ? parseInt(c.req.query("offset") || "0", 10)
      : (page - 1) * perPage;
    const search = c.req.query("search")?.trim() || "";
    const sortBy = c.req.query("sort_by") || "created_at";
    const sortOrder = (c.req.query("sort_order") || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const sortCol = USER_SORT_COLUMNS[sortBy] || USER_SORT_COLUMNS.created_at;

    const searchPattern = search ? `%${search}%` : null;

    let totalCount = 0;
    let users: any[];

    if (searchPattern) {
      const [countRow] = await sql`
        SELECT COUNT(*)::int AS total
        FROM auth."user" u
        WHERE u.email ILIKE ${searchPattern}
           OR u.name ILIKE ${searchPattern}
      `;
      totalCount = countRow?.total ?? 0;
      users = await sql.unsafe(
        `SELECT ${ADMIN_USER_SELECT_COLUMNS}
         FROM auth."user" u
         WHERE u.email ILIKE $1 OR u.name ILIKE $1
         ORDER BY ${sortCol} ${sortOrder}
         LIMIT $2 OFFSET $3`,
        [searchPattern, limit, offset]
      );
    } else {
      const [countRow] = await sql`SELECT COUNT(*)::int AS total FROM auth."user" u`;
      totalCount = countRow?.total ?? 0;
      users = await sql.unsafe(
        `SELECT ${ADMIN_USER_SELECT_COLUMNS}
         FROM auth."user" u
         ORDER BY ${sortCol} ${sortOrder}
         LIMIT $1 OFFSET $2`,
        [limit, offset]
      );
    }

    return c.json({ users, total_count: totalCount });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// POST /users - Crear usuario en better-auth
admin.post("/users", requirePermission("manage_users"), async (c) => {
  try {
    const body = await c.req.json();
    const validated = UserCreateSchema.parse(body);
    const metadata = validated.user_metadata || {};
    const provisioned = await provisionAuthUser(sql, c.get("adminPrincipal"), {
      email: validated.email,
      password: validated.password,
      name: String(metadata.name || validated.email.split("@")[0]),
      // Preserve legacy API default; the new Flow operation requires an explicit role.
      role: validated.app_metadata?.role || "authenticated",
      emailVerified: validated.email_confirm,
      metadata,
      idempotencyKey: c.req.header("Idempotency-Key"),
    }, "http:admin/users");

    const [created] = await adminUserSelect(sql`WHERE u.id = ${provisioned.id}`);
    return c.json(created);
  } catch (error: any) {
    if (error instanceof ProvisioningError) return c.json({ error: error.code, code: error.code }, error.status);
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues }, 400);
    }
    const status = String(error.message || "").includes("no existe en system.roles") ? 400 : 500;
    return c.json({ error: error.message }, status as any);
  }
});

// POST /users/generate-link - Generate invite/recovery link without sending email
admin.post("/users/generate-link", requirePermission("manage_users"), async (c) => {
  try {
    const config = requestConfigStorage.getStore();
    if (!config) {
      return c.json({ error: "No project context" }, 500);
    }

    const body = await c.req.json();
    const validated = GenerateLinkSchema.parse(body);
    const result = await generateAuthActionLink(config, {
      email: validated.email,
      type: validated.type,
      redirectTo: validated.redirect_to ?? undefined,
      expiresIn: validated.expires_in ?? undefined,
      role: validated.role ?? undefined,
    });

    return c.json(result);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues }, 400);
    }
    const message = String(error.message || "Error generating link");
    const status =
      message.includes("no existe") || message.includes("No auth redirect URL") ? 400 : 500;
    return c.json({ error: message }, status as any);
  }
});

// POST /signup-links - Create generic registration link
admin.post("/signup-links", requirePermission("manage_users"), async (c) => {
  try {
    const config = requestConfigStorage.getStore();
    if (!config) {
      return c.json({ error: "No project context" }, 500);
    }

    const body = await c.req.json();
    const validated = CreateSignupLinkSchema.parse(body);
    const link = await createSignupLink(config, {
      role: validated.role ?? undefined,
      maxUses: validated.max_uses ?? null,
      expiresIn: validated.expires_in ?? null,
      redirectTo: validated.redirect_to ?? undefined,
      userMetadata: validated.user_metadata ?? undefined,
    });

    return c.json(link);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues }, 400);
    }
    const message = String(error.message || "Error creating signup link");
    const status = message.includes("no existe") ? 400 : 500;
    return c.json({ error: message }, status as any);
  }
});

// GET /signup-links - List registration links
admin.get("/signup-links", requirePermission("manage_users"), async (c) => {
  try {
    const links = await listSignupLinks();
    return c.json({ links });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// DELETE /signup-links/:id - Revoke registration link
admin.delete("/signup-links/:id", requirePermission("manage_users"), async (c) => {
  try {
    const linkId = c.req.param("id");
    const revoked = await revokeSignupLink(linkId);
    if (!revoked) {
      return c.json({ error: "Signup link not found or already revoked" }, 404);
    }
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// POST /users/invite - Invitar usuario por email
admin.post("/users/invite", requirePermission("manage_users"), async (c) => {
  try {
    const body = await c.req.json();
    const validated = UserInviteSchema.parse(body);
    const config = requestConfigStorage.getStore();
    if (!config) {
      return c.json({ error: "Project config not available" }, 500);
    }

    const result = await sendUserInviteEmail(config, {
      email: validated.email,
      role: validated.role || undefined,
      redirectTo: validated.redirect_to || undefined,
    });

    return c.json(result);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues }, 400);
    }
    const status = String(error.message || "").includes("no existe en system.roles") ? 400 : 500;
    return c.json({ error: error.message }, status as any);
  }
});

// GET /users/:id - Obtener usuario individual
admin.get("/users/:id", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    const [user] = await adminUserSelect(sql`WHERE u.id = ${userId}`);
    if (!user) return c.json({ error: "Usuario no encontrado" }, 404);
    return c.json(user);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// GET /users/:id/sessions - Listar sesiones activas
admin.get("/users/:id/sessions", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    const [existing] = await sql`SELECT id FROM auth."user" WHERE id = ${userId} LIMIT 1`;
    if (!existing) return c.json({ error: "Usuario no encontrado" }, 404);

    const rows = await sql`
      SELECT id, "userId", token, "ipAddress", "userAgent",
             "expiresAt", "createdAt", "updatedAt"
      FROM auth.session
      WHERE "userId" = ${userId}
      ORDER BY "createdAt" DESC
    `;

    const sessions = rows.map((row: any) => ({
      id: row.id,
      user_id: row.userId,
      token_preview: row.token ? `${String(row.token).slice(0, 8)}…` : null,
      ip_address: row.ipAddress,
      user_agent: row.userAgent,
      expires_at: row.expiresAt,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    }));

    return c.json({ sessions, total_count: sessions.length });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// DELETE /users/:id/sessions/:sessionId - Revocar una sesión
admin.delete("/users/:id/sessions/:sessionId", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    const sessionId = c.req.param("sessionId");
    const result = await sql`
      DELETE FROM auth.session
      WHERE id = ${sessionId} AND "userId" = ${userId}
      RETURNING id
    `;
    if (result.length === 0) {
      return c.json({ error: "Sesión no encontrada" }, 404);
    }
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// DELETE /users/:id/sessions - Revocar todas las sesiones
admin.delete("/users/:id/sessions", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    const [existing] = await sql`SELECT id FROM auth."user" WHERE id = ${userId} LIMIT 1`;
    if (!existing) return c.json({ error: "Usuario no encontrado" }, 404);

    await sql`DELETE FROM auth.session WHERE "userId" = ${userId}`;
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// POST /users/:id/ban - Banear usuario y revocar sesiones
admin.post("/users/:id/ban", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const validated = BanUserSchema.parse(body);

    const [existing] = await sql`SELECT id FROM auth."user" WHERE id = ${userId} LIMIT 1`;
    if (!existing) return c.json({ error: "Usuario no encontrado" }, 404);

    await sql`
      UPDATE auth."user"
      SET banned = TRUE,
          "banReason" = ${validated.reason ?? null},
          "banExpires" = ${validated.expires_at ?? null},
          "updatedAt" = NOW()
      WHERE id = ${userId}
    `;
    await sql`DELETE FROM auth.session WHERE "userId" = ${userId}`;

    invalidateBannedCache(currentProjectId());

    const [user] = await adminUserSelect(sql`WHERE u.id = ${userId}`);
    return c.json(user);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues }, 400);
    }
    return c.json({ error: error.message }, 500);
  }
});

// POST /users/:id/unban - Quitar ban
admin.post("/users/:id/unban", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    const [existing] = await sql`SELECT id FROM auth."user" WHERE id = ${userId} LIMIT 1`;
    if (!existing) return c.json({ error: "Usuario no encontrado" }, 404);

    await sql`
      UPDATE auth."user"
      SET banned = FALSE,
          "banReason" = NULL,
          "banExpires" = NULL,
          "updatedAt" = NOW()
      WHERE id = ${userId}
    `;

    invalidateBannedCache(currentProjectId());

    const [user] = await adminUserSelect(sql`WHERE u.id = ${userId}`);
    return c.json(user);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// PUT /users/:id - Actualizar usuario en better-auth
admin.put("/users/:id", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    const body = await c.req.json();
    const validated = UserUpdateSchema.parse(body);
    const nextRole = validated.app_metadata?.role;

    if (nextRole) {
      await ensureRoleExists(nextRole);
    }

    const [existing] = await sql`SELECT id, email, metadata FROM auth."user" WHERE id = ${userId} LIMIT 1`;
    if (!existing) {
      return c.json({ error: "Usuario no encontrado" }, 404);
    }

    const currentMetadata =
      typeof existing.metadata === "string" && existing.metadata
        ? JSON.parse(existing.metadata)
        : {};
    const nextMetadata = validated.user_metadata !== undefined
      ? { ...currentMetadata, ...validated.user_metadata }
      : currentMetadata;

    const nextEmail = validated.email ? validated.email.toLowerCase().trim() : existing.email;
    const nextName = nextMetadata.name || nextEmail.split("@")[0];

    await sql`
      UPDATE auth."user"
      SET
        email = ${nextEmail},
        name = ${nextName},
        "emailVerified" = COALESCE(${validated.email_confirm ?? null}, "emailVerified"),
        role = COALESCE(${nextRole ?? null}, role),
        metadata = ${JSON.stringify(nextMetadata)},
        "updatedAt" = NOW()
      WHERE id = ${userId}
    `;

    if (validated.password) {
      const hashed = await hashBetterAuthPassword(validated.password);
      const account = await sql`
        SELECT id FROM auth.account
        WHERE "userId" = ${userId} AND "providerId" = 'credential'
        LIMIT 1
      `;
      if (account.length > 0) {
        await sql`
          UPDATE auth.account
          SET password = ${hashed}, "accountId" = ${nextEmail}, "updatedAt" = NOW()
          WHERE id = ${account[0].id}
        `;
      } else {
        await sql`
          INSERT INTO auth.account (
            id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt"
          )
          VALUES (
            ${crypto.randomUUID()}, ${nextEmail}, 'credential', ${userId}, ${hashed}, NOW(), NOW()
          )
        `;
      }
    } else if (validated.email) {
      await sql`
        UPDATE auth.account
        SET "accountId" = ${nextEmail}, "updatedAt" = NOW()
        WHERE "userId" = ${userId} AND "providerId" = 'credential'
      `;
    }

    const [updated] = await adminUserSelect(sql`WHERE u.id = ${userId}`);
    return c.json(updated);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues }, 400);
    }
    const message = error.message || "Error actualizando usuario";
    const status = String(message).includes("no existe en system.roles") ? 400 : 500;
    return c.json({ error: message }, status as any);
  }
});

// DELETE /users/:id - Eliminar usuario en better-auth
admin.delete("/users/:id", requirePermission("manage_users"), async (c) => {
  try {
    const userId = c.req.param("id");
    await sql`DELETE FROM auth.account WHERE "userId" = ${userId}`;
    const result = await sql`DELETE FROM auth."user" WHERE id = ${userId} RETURNING id`;
    if (result.length === 0) return c.json({ error: "Usuario no encontrado" }, 404);

    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [INFRA] Asignar rol internamente.
//
// Used to authenticate with a process-wide X-Admin-Api-Key, which was one key
// for every tenant this process serves. It also meant the route answered 403 to
// everyone whenever that key was unset — as it was in production — so the
// obvious repair for anyone finding it broken was to set the key and restore
// the master key with it. Now it proves the same service_role as every other
// privileged route: a token signed with the project's own secret.
admin.post("/users/:user_id/role", async (c) => {
  try {
    requireServiceRole(c.req.header("Authorization"));
  } catch (error: any) {
    return c.json({ error: error.message || "Unauthorized" }, 401);
  }

  const userId = c.req.param("user_id");
  const { role } = await c.req.json();

  try {
    await ensureRoleExists(role);

    const [row] = await sql`
      UPDATE auth."user"
      SET role = ${role}, "updatedAt" = NOW()
      WHERE id = ${userId}
      RETURNING id, email, role
    `;

    if (!row) return c.json({ error: "Usuario no encontrado" }, 404);

    return c.json({
      user_id: row.id,
      email: row.email,
      app_metadata: { role: row.role },
    });
  } catch (error: any) {
    const status = String(error.message || "").includes("no existe en system.roles") ? 400 : 500;
    return c.json({ error: error.message }, status as any);
  }
});

// [GESTIÓN] Roles en system.roles
admin.get("/roles", requirePermission("manage_roles"), async (c) => {
  try {
    const roles = await sql`SELECT * FROM system.roles ORDER BY name`;
    return c.json(roles);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.post("/roles", requirePermission("manage_roles"), async (c) => {
  try {
    const body = await c.req.json();
    const { name, description, permissions } = RoleCreateSchema.parse(body);

    const [result] = await sql`
      INSERT INTO system.roles (name, description, permissions)
      VALUES (${name}, ${description || null}, ${sql.json(permissions || {})})
      RETURNING *
    `;
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.get("/roles/:id", requirePermission("manage_roles"), async (c) => {
  try {
    const roleId = c.req.param("id");
    const [role] = await sql`
      SELECT * FROM system.roles WHERE id = ${roleId}::uuid LIMIT 1
    `;
    if (!role) return c.json({ error: "Rol no encontrado" }, 404);
    return c.json(role);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

admin.put("/roles/:id", requirePermission("manage_roles"), async (c) => {
  try {
    const roleId = c.req.param("id");
    const body = await c.req.json();
    const validated = RoleUpdateSchema.parse(body);

    const [existing] = await sql`
      SELECT id, name FROM system.roles WHERE id = ${roleId}::uuid LIMIT 1
    `;
    if (!existing) return c.json({ error: "Rol no encontrado" }, 404);

    if (validated.name && validated.name !== existing.name) {
      const duplicate = await sql`
        SELECT id FROM system.roles WHERE name = ${validated.name} AND id <> ${roleId}::uuid LIMIT 1
      `;
      if (duplicate.length > 0) {
        return c.json({ error: `Ya existe un rol con nombre '${validated.name}'` }, 409);
      }
    }

    const [updated] = await sql`
      UPDATE system.roles
      SET
        name = COALESCE(${validated.name ?? null}, name),
        description = COALESCE(${validated.description ?? null}, description),
        permissions = COALESCE(${validated.permissions ? sql.json(validated.permissions) : null}, permissions),
        updated_at = NOW()
      WHERE id = ${roleId}::uuid
      RETURNING *
    `;
    return c.json(updated);
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return c.json({ error: error.issues }, 400);
    }
    return c.json({ error: error.message }, 500);
  }
});

admin.delete("/roles/:id", requirePermission("manage_roles"), async (c) => {
  try {
    const roleId = c.req.param("id");
    const [role] = await sql`
      SELECT id, name FROM system.roles WHERE id = ${roleId}::uuid LIMIT 1
    `;
    if (!role) return c.json({ error: "Rol no encontrado" }, 404);

    const [configRow] = await sql`
      SELECT default_signup_role FROM system.auth_config LIMIT 1
    `;
    if (configRow?.default_signup_role === role.name) {
      return c.json(
        { error: `No se puede eliminar el rol '${role.name}' porque es el default_signup_role` },
        400
      );
    }

    const usersWithRole = await sql`
      SELECT id FROM auth."user" WHERE role = ${role.name} LIMIT 1
    `;
    if (usersWithRole.length > 0) {
      return c.json(
        { error: `No se puede eliminar el rol '${role.name}' porque hay usuarios asignados` },
        400
      );
    }

    await sql`DELETE FROM system.roles WHERE id = ${roleId}::uuid`;
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// POST /auth/invalidate - Evict cached better-auth instance (service role)
admin.post("/auth/invalidate", requireServiceRoleOnly, async (c) => {
  try {
    const projectId = currentProjectId();
    if (!projectId) {
      return c.json({ error: "Project ID not available" }, 500);
    }
    invalidateAuthInstance(projectId);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [VALIDACIÓN] Validar workflow antes de guardar
admin.post("/workflow/validate", async (c) => {
  const authHeader = c.req.header("Authorization");
  try {
    requireServiceRole(authHeader);
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }

  try {
    const { workflow_code } = await c.req.json();
    const result = await validateWorkflowCode(workflow_code);
    return c.json(result, getWorkflowValidationStatusCode(result));
  } catch (error: any) {
    logger.error("Error in /admin/workflow/validate", error);
    return c.json({ error: error.message }, 500);
  }
});

// [CATÁLOGO] Nodos instalados
admin.get("/nodes", requireAdminUser, async (c) => {
  try {
    const { getAllResolvedNodes } = await import("../workflow/nodes/registry");
    const { generateCatalog, getCatalogUiGroups } = await import("../workflow/nodes/metadata");
    
    const resolvedNodes = await getAllResolvedNodes();
    const catalog = generateCatalog(resolvedNodes);
    const ui_groups = getCatalogUiGroups();
    
    return c.json({ catalog, ui_groups });
  } catch (error: any) {
    logger.error("Error generating node catalog", error);
    return c.json({ error: error.message }, 500);
  }
});

// [CATÁLOGO] Modelos AI disponibles por proveedor
const modelsCache = new Map<string, { data: any[]; expires: number }>();
const MODELS_CACHE_TTL = 15 * 60 * 1000; // 15 min

admin.get("/models", async (c) => {
  const authHeader = c.req.header("Authorization");
  try {
    requireServiceRole(authHeader);
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }

  const provider = c.req.query("provider");
  const credentialId = c.req.query("credential_id");

  if (!provider) return c.json({ error: "Falta query param: provider" }, 400);

  try {
    if (provider === "openrouter") {
      const { getManagedAIPolicy } = await import("../workflow/nodes/ai/managed");
      const models = getManagedAIPolicy().allowedModels.map((id) => ({ id, name: id }));
      return c.json({ provider, models, cached: true, managed: true });
    }

    if (!credentialId) return c.json({ error: "Falta query param: credential_id" }, 400);

    const cacheKey = `${provider}:${credentialId}`;
    const cached = modelsCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      return c.json({ provider, models: cached.data, cached: true });
    }

    const { decryptData } = await import("../core/encryption");
    const [cred] = await sql`
      SELECT data_encrypted FROM system.credentials WHERE id = ${credentialId}
    `;
    if (!cred) return c.json({ error: "Credencial no encontrada" }, 404);

    const decrypted = decryptData(cred.data_encrypted);
    const apiKey = typeof decrypted === "string"
      ? decrypted
      : decrypted.apiKey || decrypted.api_key || decrypted.token || "";

    if (!apiKey) return c.json({ error: "API Key no encontrada en la credencial" }, 400);

    const { listModels } = await import("../workflow/nodes/ai/providers");
    const models = await listModels(provider, apiKey);

    modelsCache.set(cacheKey, { data: models, expires: Date.now() + MODELS_CACHE_TTL });

    return c.json({ provider, models, cached: false });
  } catch (error: any) {
    logger.error(`Error fetching models for ${provider}`, error);
    return c.json({ error: error.message }, 500);
  }
});

// [INFRA] Estado de workers
admin.get("/workers", requireAdminUser, async (c) => {
  try {
    return c.json(getWorkerPoolStats());
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [INFRA] Resetear circuit breaker de workers
admin.post("/workers/reset", requireAdminUser, async (c) => {
  try {
    const { worker_id } = c.req.query();
    const workerId = worker_id ? parseInt(worker_id) : undefined;
    resetWorkerCircuitBreaker(workerId);
    return c.json({
      success: true,
      message: workerId !== undefined
        ? `Circuit breaker reseteado para worker ${workerId}`
        : "Circuit breaker reseteado para todos los workers"
    });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [INFRA] Estado de la cola de jobs
admin.get("/queue", requireAdminUser, async (c) => {
  try {
    const stats = await getQueueStats();
    return c.json(stats);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [INFRA] Estado del caché
admin.get("/cache", requireAdminUser, async (c) => {
  try {
    return c.json(getCacheStats());
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [INFRA] Invalidar caché de endpoints.
// Layer 2 ENVIRONMENTS_PLAN.md — accepts an optional `?mode=` query param:
//   - omitted | "all"  → invalidate BOTH live and draft namespaces (safe default
//                        for callers that don't know which environment they touched).
//   - "live"           → only the live namespace.
//   - "draft"          → only the draft (preview) namespace.
// The control plane uses "live" after `promote-drafts` (drafts vanish anyway
// from the DB on promote) and "draft" after `discard-drafts`. Frontends that
// just want to nuke everything can pass "all".
admin.delete("/cache/endpoints", requireAdminUser, async (c) => {
  try {
    const { name, mode } = c.req.query();
    const normalizedMode: "all" | "live" | "draft" =
      mode === "live" || mode === "draft" ? mode : "all";
    await invalidateEndpointCache(name || undefined, normalizedMode);
    const target =
      normalizedMode === "all"
        ? "live + draft"
        : normalizedMode;
    return c.json({
      success: true,
      mode: normalizedMode,
      message: name
        ? `Cache invalidado (${target}) para endpoint: ${name}`
        : `Cache de endpoints invalidado completamente (${target})`,
    });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [INFRA] Invalidar caché de workflows
admin.delete("/cache/workflows", requireAdminUser, async (c) => {
  try {
    const { id } = c.req.query();
    await invalidateWorkflowCache(id || undefined);
    return c.json({
      success: true,
      message: id ? `Cache invalidado para workflow: ${id}` : "Cache de workflows invalidado completamente",
    });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [REALTIME] WebSocket stats
admin.get("/realtime", requireAdminUser, async (c) => {
  try {
    const { getRealtimeStats } = await import("../core/realtime");
    return c.json(getRealtimeStats());
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [DEBUG] Obtener eventos de ejecución
admin.get("/executions/:id/events", async (c) => {
  const authHeader = c.req.header("Authorization");
  try {
    requireServiceRole(authHeader);
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }

  const executionId = c.req.param("id");
  const cursor = parseInt(c.req.query("cursor") || "0");

  try {
    const events = await debugEventBus.getEvents(executionId, cursor);
    return c.json({
      execution_id: executionId,
      events,
      next_cursor: cursor + events.length
    });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// [DEBUG] Trace unificado por ejecución — correlaciona eventos en un árbol por node_id.
// Pensado para abrir una ejecución y ver de un vistazo: duración por nodo, inputs/outputs,
// errores (stack saneado), snapshot al fallo y decisiones de branches. Lectura directa
// de Redis; no ejecuta workflow.
admin.get("/executions/:id/trace", async (c) => {
  const authHeader = c.req.header("Authorization");
  try {
    requireServiceRole(authHeader);
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }

  const executionId = c.req.param("id");

  try {
    const events = await debugEventBus.getEvents(executionId, 0);

    type NodeTrace = {
      node_id: string;
      node_type?: string;
      node_label?: string;
      status: "pending" | "completed" | "failed";
      started_at?: number;
      ended_at?: number;
      duration_ms?: number;
      output_summary?: any;
      error?: { message?: string; type?: string; stack?: string };
      failure_snapshot?: { nodes_results: Record<string, any>; nodes_inputs: Record<string, any> };
      branch_decision?: Record<string, any>;
      events: any[];
    };

    const nodes: Record<string, NodeTrace> = {};
    const executionOrder: string[] = [];
    let workflow: {
      status: "pending" | "running" | "completed" | "failed";
      started_at?: number;
      ended_at?: number;
      duration_ms?: number;
      error?: { message?: string; type?: string };
    } = { status: "pending" };

    const ensureNode = (id: string | undefined, ev: any): NodeTrace | undefined => {
      if (!id) return undefined;
      if (!nodes[id]) {
        nodes[id] = {
          node_id: id,
          node_type: ev.node_type,
          node_label: ev.node_label,
          status: "pending",
          events: [],
        };
      }
      const n = nodes[id];
      if (ev.node_type && !n.node_type) n.node_type = ev.node_type;
      if (ev.node_label && !n.node_label) n.node_label = ev.node_label;
      return n;
    };

    for (const ev of events) {
      const node = ensureNode(ev.node_id, ev);
      if (node) node.events.push(ev);

      switch (ev.type) {
        case "execution_started":
          workflow = { ...workflow, status: "running", started_at: ev.ts };
          break;
        case "execution_completed":
          workflow = {
            ...workflow,
            status: "completed",
            ended_at: ev.ts,
            duration_ms: ev.payload?.duration_ms,
          };
          break;
        case "execution_failed":
          workflow = {
            ...workflow,
            status: "failed",
            ended_at: ev.ts,
            duration_ms: ev.payload?.duration_ms,
            error: { message: ev.error, type: ev.error_type },
          };
          break;
        case "node_started":
          if (node) {
            if (!executionOrder.includes(node.node_id)) executionOrder.push(node.node_id);
            node.started_at = ev.ts;
          }
          break;
        case "node_completed":
          if (node) {
            node.status = "completed";
            node.ended_at = ev.ts;
            node.duration_ms = ev.payload?.duration_ms;
            node.output_summary = ev.payload?.result_summary ?? ev.payload?.summary;
          }
          break;
        case "node_failed":
          if (node) {
            node.status = "failed";
            node.ended_at = ev.ts;
            if (node.started_at) node.duration_ms = ev.ts - node.started_at;
            node.error = {
              message: ev.error,
              type: ev.error_type,
              stack: ev.error_stack,
            };
            if (ev.failure_snapshot) node.failure_snapshot = ev.failure_snapshot;
          }
          break;
        case "branch_decided":
          if (node) node.branch_decision = ev.payload;
          break;
      }
    }

    return c.json({
      execution_id: executionId,
      workflow,
      execution_order: executionOrder,
      nodes,
      event_count: events.length,
    });
  } catch (error: any) {
    logger.error(`Failed to build trace for ${executionId}`, error);
    return c.json({ error: error.message }, 500);
  }
});

// [DEBUG] Obtener historial de ejecuciones (desde telemetría)
admin.get("/executions", async (c) => {
  const authHeader = c.req.header("Authorization");
  try {
    requireServiceRole(authHeader);
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }

  const endpointId = c.req.query("endpoint_id");
  const triggerType = c.req.query("trigger_type") || "api";
  const limit = parseInt(c.req.query("limit") || "20");
  const offset = parseInt(c.req.query("offset") || "0");
  const fetchWindow = triggerType === "all" ? limit + offset : limit;
  const fetchOffset = triggerType === "all" ? 0 : offset;

  try {
    // Structured failure reason (DYP-266), read through to_jsonb so a project
    // whose database predates the columns still answers (no DDL on this path).
    const fetchWebhookRuns = async () => {
      return await sql`
        SELECT
          wr.id as execution_id,
          wr.endpoint_id::text as workflow_id,
          e.name as endpoint_name,
          wr.received_at as ts,
          wr.status,
          COALESCE(
            FLOOR(EXTRACT(EPOCH FROM (wr.finished_at - wr.started_at)) * 1000)::int,
            0
          ) as duration_ms,
          'webhook' as trigger_source,
          wr.error as error_message,
          to_jsonb(wr)->>'reason_code' as reason_code,
          jsonb_strip_nulls(jsonb_build_object(
            'reason_code', to_jsonb(wr)->>'reason_code',
            'expect_result', to_jsonb(wr)->'error_detail'->'expect_result'
          )) as metadata
        FROM system.webhook_runs wr
        LEFT JOIN system.endpoints e ON e.id = wr.endpoint_id
        WHERE ${endpointId ? sql`wr.endpoint_id = ${endpointId}::uuid` : sql`TRUE`}
        ORDER BY wr.received_at DESC
        LIMIT ${fetchWindow}
        OFFSET ${fetchOffset}
      `;
    };

    const fetchScheduleRuns = async () => {
      return await sql`
        SELECT
          sr.id as execution_id,
          sr.endpoint_id::text as workflow_id,
          e.name as endpoint_name,
          sr.scheduled_for as ts,
          sr.status,
          COALESCE(
            FLOOR(EXTRACT(EPOCH FROM (sr.finished_at - sr.started_at)) * 1000)::int,
            0
          ) as duration_ms,
          'schedule' as trigger_source,
          sr.error as error_message,
          to_jsonb(sr)->>'reason_code' as reason_code,
          jsonb_strip_nulls(jsonb_build_object(
            'reason_code', to_jsonb(sr)->>'reason_code',
            'expect_result', to_jsonb(sr)->'error_detail'->'expect_result'
          )) as metadata
        FROM system.schedule_runs sr
        LEFT JOIN system.endpoints e ON e.id = sr.endpoint_id
        WHERE ${endpointId ? sql`sr.endpoint_id = ${endpointId}::uuid` : sql`TRUE`}
        ORDER BY sr.scheduled_for DESC
        LIMIT ${fetchWindow}
        OFFSET ${fetchOffset}
      `;
    };

    const fetchApiRuns = async () => {
      return await metricsSql`
        SELECT
          COALESCE(request_id::text, workflow_id::text) as execution_id,
          workflow_id::text as workflow_id,
          time as ts,
          status,
          duration_ms,
          endpoint_name,
          trigger_source,
          error_message,
          metadata->>'reason_code' as reason_code,
          jsonb_strip_nulls(
            jsonb_build_object(
              'type', metadata->>'type',
              'nodes', metadata->'nodes',
              'reason_code', metadata->>'reason_code',
              'expect_result', metadata->'expect_result'
            )
          ) as metadata
        FROM public.engine_executions
        WHERE project_id = ${currentProjectId()}
          AND trigger_source = 'api'
          AND ${endpointId ? metricsSql`workflow_id = ${endpointId}::uuid` : metricsSql`TRUE`}
        ORDER BY time DESC
        LIMIT ${fetchWindow}
        OFFSET ${fetchOffset}
      `;
    };

    if (triggerType === "webhook") {
      return c.json(await fetchWebhookRuns());
    }

    if (triggerType === "schedule") {
      return c.json(await fetchScheduleRuns());
    }

    if (triggerType === "all") {
      const [webhookRuns, scheduleRuns, apiRuns] = await Promise.all([
        fetchWebhookRuns(),
        fetchScheduleRuns(),
        fetchApiRuns(),
      ]);
      const combined = [...webhookRuns, ...scheduleRuns, ...apiRuns]
        .sort((a: any, b: any) => new Date(b.ts).getTime() - new Date(a.ts).getTime())
        .slice(offset, offset + limit);
      return c.json(combined);
    }

    return c.json(await fetchApiRuns());
  } catch (error: any) {
    logger.error("Error fetching executions history", error);
    return c.json({ error: error.message }, 500);
  }
});

export default admin;
