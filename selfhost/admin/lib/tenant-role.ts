/**
 * Per-app database role for the self-host box (same design as the cloud).
 *
 * Without it every app's SQL runs as `postgres`, the cluster superuser: one
 * app could read another app's database or the registry (with everyone's
 * keys). With the engine on PROJECT_SQL_ROLE_MODE=enforce, the SQL an app
 * authors (dypai_database steps, ctx.db in code, POST /admin/db/sql) runs on a
 * login AUTHENTICATED as `tenant_<db name>`: no admin attribute, member of no
 * role, CONNECT only on its own database, read-only on auth/system/storage,
 * owner of its own tables. PostgreSQL itself enforces the boundary.
 *
 * The password is never stored: engine and this tool derive it from
 * PROJECT_SQL_ROLE_SECRET (in .env) with
 *   HMAC-SHA256(secret, "dypai-tenant-sql:v1:" + role), base64url, no padding
 * — byte-identical to engine/src/core/project-sql-role.ts deriveTenantPassword.
 * Postgres only receives a SCRAM-SHA-256 verifier of it.
 *
 * The SQL is the cloud's provisioning script, vendored verbatim in
 * registry/provision_tenant_sql_role.sql. Idempotent: safe to run again at
 * any time, and it MUST be run again after DDL executed as `postgres` in the
 * app database (an import, a migration applied by an admin tool), because it
 * hands superuser-owned tables over to the tenant role. Without that, the app
 * cannot read tables the superuser created.
 *
 * Imported by the admin CLI (new-app, `./dypai up`) and by the import track.
 */
import postgres from "postgres";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";

const SQL_FILE = `${process.env.DYPAI_SELFHOST_ROOT || "/selfhost"}/registry/provision_tenant_sql_role.sql`;
const DB_NAME_RE = /^[a-z][a-z0-9_]{0,55}$/;
const MIN_SECRET_LENGTH = 32;

/** Databases of the box itself, never reachable by an app's role. */
export const PLATFORM_DATABASES = ["dypai_registry", "postgres", "dypai_app_template"];

export function tenantRoleName(dbName: string): string {
  if (!DB_NAME_RE.test(dbName)) throw new Error(`database name '${dbName}' is not a plain identifier`);
  return `tenant_${dbName}`;
}

export function deriveTenantPassword(secret: string, role: string): string {
  return crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(`dypai-tenant-sql:v1:${role}`, "utf8").digest("base64url");
}

/** What PostgreSQL stores for `password` (RFC 5802 / 7677), so the plaintext never reaches the server. */
export function scramSha256Verifier(password: string, salt = crypto.randomBytes(16), iterations = 4096): string {
  const salted = crypto.pbkdf2Sync(Buffer.from(password, "utf8"), salt, iterations, 32, "sha256");
  const clientKey = crypto.createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = crypto.createHash("sha256").update(clientKey).digest();
  const serverKey = crypto.createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/**
 * The vendored psql script made runnable over a plain connection: psql
 * meta-commands and the BEGIN/COMMIT pair removed (the caller's transaction
 * wraps it), the two psql variables replaced by literals. Both values are
 * validated against the same patterns the script itself checks, and neither
 * can contain a quote.
 */
export function renderProvisionSql(role: string, verifier: string, template = readFileSync(SQL_FILE, "utf8")): string {
  if (!/^tenant_[a-z][a-z0-9_]{0,55}$/.test(role)) throw new Error(`invalid tenant role ${role}`);
  if (!/^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(verifier)) throw new Error("invalid verifier");
  const lines = template.split("\n").filter((l) => !/^\\/.test(l) && l.trim() !== "BEGIN;" && l.trim() !== "COMMIT;");
  const sql = lines.join("\n");
  if (!sql.includes(":'tenant_role'") || !sql.includes(":'tenant_verifier'")) throw new Error("provisioning script has no role/verifier variables");
  return sql.replaceAll(":'tenant_role'", `'${role}'`).replaceAll(":'tenant_verifier'", `'${verifier}'`);
}

export interface EnsureTenantRoleOptions {
  /** App database name, e.g. `app_shop`. The role is `tenant_<dbName>`. */
  dbName: string;
  /** PROJECT_SQL_ROLE_SECRET (>= 32 chars). Default: process.env. */
  secret?: string;
  /** Superuser connection URL to the APP database. Default: postgres@postgres:5432/<dbName> with POSTGRES_PASSWORD. */
  adminUrl?: string;
}

export interface EnsureTenantRoleResult {
  role: string;
  /** Warnings PostgreSQL raised (objects it could not re-own, …). */
  warnings: string[];
}

/**
 * Create or repair `tenant_<dbName>` and its grants/ownership in that app
 * database. Throws (and changes nothing: one transaction) if the database
 * holds objects that defeat the role (untrusted-language functions, dblink,
 * unknown event triggers…), if the secret is missing, or on any SQL error.
 */
export async function ensureTenantRole(opts: EnsureTenantRoleOptions): Promise<EnsureTenantRoleResult> {
  const secret = (opts.secret ?? process.env.PROJECT_SQL_ROLE_SECRET ?? "").trim();
  if (secret.length < MIN_SECRET_LENGTH) throw new Error("PROJECT_SQL_ROLE_SECRET missing or shorter than 32 characters (run ./dypai up)");
  const role = tenantRoleName(opts.dbName);
  const sqlText = renderProvisionSql(role, scramSha256Verifier(deriveTenantPassword(secret, role)));
  const url = opts.adminUrl
    ?? `postgresql://postgres:${encodeURIComponent(process.env.POSTGRES_PASSWORD || "")}@postgres:5432/${opts.dbName}`;
  const warnings: string[] = [];
  const db = postgres(url, { max: 1, onnotice: (n: any) => { if (n?.severity === "WARNING") warnings.push(String(n.message)); } });
  try {
    await db.begin((tx) => tx.unsafe(sqlText));
  } finally {
    await db.end();
  }
  return { role, warnings };
}

/** No PUBLIC CONNECT on the box's own databases (registry, postgres, template). Idempotent. */
export async function lockDownPlatformDatabases(adminUrl?: string): Promise<void> {
  const url = adminUrl ?? `postgresql://postgres:${encodeURIComponent(process.env.POSTGRES_PASSWORD || "")}@postgres:5432/postgres`;
  const db = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const existing = await db`SELECT datname FROM pg_database WHERE datname = ANY(${PLATFORM_DATABASES})`;
    for (const { datname } of existing) await db.unsafe(`REVOKE CONNECT ON DATABASE "${datname}" FROM PUBLIC`);
  } finally {
    await db.end();
  }
}
