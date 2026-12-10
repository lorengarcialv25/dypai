/**
 * Per-app SQL roles (hardening track: PROJECT_SQL_ROLE_MODE=enforce). The
 * engine then runs each app's SQL as `tenant_<db_name>`, so:
 *   - after DDL done here as postgres (migrations) the new objects are handed
 *     to that role with ensureTenantRole() from admin/lib/tenant-role.ts
 *     (mounted read-only into this container; absent → no-op);
 *   - execute_sql runs as that role (SET LOCAL ROLE), like the app itself.
 * Writes to system.endpoints / applied_migrations stay as postgres.
 */
import crypto from "node:crypto";
import postgres from "postgres";
import { appDb, env, type App } from "./box";

const enforced = () => env("PROJECT_SQL_ROLE_MODE").toLowerCase() === "enforce";
const MODULE = env("TENANT_ROLE_MODULE", "/opt/dypai-api/selfhost-admin/lib/tenant-role.ts");

type EnsureTenantRole = (o: { dbName: string; secret?: string; adminUrl?: string }) => Promise<{ role: string; warnings: string[] }>;
let loaded: EnsureTenantRole | null | undefined;

async function loadEnsure(): Promise<EnsureTenantRole | null> {
  if (loaded !== undefined) return loaded;
  try {
    const mod = await import(MODULE);
    loaded = typeof mod.ensureTenantRole === "function" ? mod.ensureTenantRole : null;
  } catch {
    loaded = null;
  }
  return loaded;
}

/** Call after DDL run as postgres. Returns warnings (never throws: the DDL is already committed). */
export async function afterSchemaChange(app: App): Promise<string[]> {
  const ensure = await loadEnsure();
  if (!ensure) return enforced() ? [`PROJECT_SQL_ROLE_MODE=enforce but ${MODULE} is not available: new tables may not be readable by the app`] : [];
  try {
    const r = await ensure({ dbName: app.db_name });
    return r.warnings || [];
  } catch (e: any) {
    return [`tenant role sync failed: ${e?.message || e}`];
  }
}

/** The role execute_sql should act as, or null (postgres) when roles are not enforced. */
export async function sqlRoleFor(app: App): Promise<string | null> {
  if (!enforced()) return null;
  const role = `tenant_${app.db_name}`;
  const [r] = await appDb(app.db_name)`SELECT 1 FROM pg_roles WHERE rolname = ${role}`;
  return r ? role : null;
}

const tenantPools = new Map<string, postgres.Sql>();
/**
 * A connection LOGGED IN as the app's role (password derived from
 * PROJECT_SQL_ROLE_SECRET, like the engine). Not `postgres` + SET ROLE: a
 * session whose user is the superuser can always go back with RESET ROLE
 * (even inside a DO block), so that would not be a boundary.
 */
export function tenantDb(app: App, role: string): postgres.Sql {
  let sql = tenantPools.get(role);
  if (!sql) {
    const secret = env("PROJECT_SQL_ROLE_SECRET");
    if (secret.length < 32) throw new Error("PROJECT_SQL_ROLE_SECRET missing: cannot log in as the app's role");
    const password = crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(`dypai-tenant-sql:v1:${role}`, "utf8").digest("base64url");
    sql = postgres({
      host: env("POSTGRES_HOST", "postgres"), port: 5432, database: app.db_name,
      username: role, password, max: 2, idle_timeout: 60, onnotice: () => {},
    });
    tenantPools.set(role, sql);
  }
  return sql;
}
