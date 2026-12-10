/**
 * Client-authored SQL on the project's own unprivileged role (incident 2026-11-29).
 *
 * In pool mode the engine reaches every project database on the shared cluster
 * as `postgres`, the cluster superuser (project-config.ts rebuilds the URL with
 * FREE_MASTER_DB_PASS). The SQL that customers write — the `dypai_database`
 * node, `ctx.db.*` in code nodes (in process, Compute and CF), and
 * `POST /admin/db/sql` — has so far been contained only by a lexical filter
 * (workflow/sql/sql-guard.ts). This module lets that SQL run on a connection
 * AUTHENTICATED as `tenant_<database name>`, the per-project role the MCP
 * provisions (dypai-mcp, app/backend/mcp/db/tenant_sql_role.py). That role has
 * no administrative attribute and is a member of no role, so PostgreSQL itself
 * refuses COPY ... PROGRAM, server files, untrusted extensions, role changes and
 * writes to `auth` / `system` / `storage`, whatever the filter misses.
 *
 * A real login and not `SET ROLE`: `SET ROLE` is undone by `RESET ROLE` from the
 * very SQL it is meant to contain. Only `session_user` being unprivileged holds.
 *
 * The engine never creates or repairs the role. Provisioning stays with the MCP
 * and `scripts/provision_tenant_sql_roles.py` (dypai-mcp). The password is not
 * stored anywhere: both sides derive it from one shared secret with
 * HMAC-SHA256(secret, "dypai-tenant-sql:v1:" + role), base64url without padding,
 * byte-for-byte what `derive_tenant_password` does in the MCP.
 *
 * Platform work (auth, realtime, quotas, storage, system.*, the legacy UUID
 * bridge, semantic index metadata) keeps the platform connection. Only the
 * surfaces that call `resolveClientSql` move.
 *
 * SWITCHES (read on every call; a rollout needs only an env change + restart):
 *   PROJECT_SQL_ROLE_MODE=off|shadow|enforce          default off
 *     off     — nothing changes, no extra connection, no extra query.
 *     shadow  — client SQL keeps running on the platform connection. After it
 *               SUCCEEDS, the same text is planned (EXPLAIN, never executed)
 *               as the tenant role inside a READ ONLY transaction that is
 *               rolled back, and `[sql-role] would_fail` / `would_differ` is
 *               logged when the role could not have run it or RLS would apply.
 *     enforce — client SQL runs on the tenant connection. If the role does not
 *               exist, cannot log in, or turns out privileged, the statement
 *               FAILS (PROJECT_SQL_ROLE_UNAVAILABLE). Never a fallback to the
 *               superuser connection.
 *   PROJECT_SQL_ROLE_PROJECT_IDS=<id>,<id>            default empty = every project
 *     When set, shadow/enforce apply only to these projects; every other
 *     project behaves exactly as with `off`.
 *   PROJECT_SQL_ROLE_SECRET                           same VALUE as the MCP's
 *     MCP_TENANT_SQL_SECRET (>= 32 chars). Missing in enforce → listed projects fail closed.
 *   PROJECT_SQL_ROLE_POOL_MAX (3), PROJECT_SQL_ROLE_IDLE_TIMEOUT_S (60),
 *   PROJECT_SQL_ROLE_MAX_POOLS (200), PROJECT_SQL_ROLE_RETRY_MS (30000),
 *   PROJECT_SQL_ROLE_SHADOW_TTL_MS (600000), PROJECT_SQL_ROLE_SHADOW_MAX_INFLIGHT (4).
 *
 * Only databases on the platform's shared cluster are affected (host equal to
 * FREE_MASTER_DB_HOST). A project on its own external server keeps its stored
 * credentials, which are the customer's own and not ours.
 */
import postgres, { type Sql } from "postgres";
import { createHash, createHmac } from "node:crypto";
import { logger } from "./logger";
import { getSettings } from "./config";
import { requestConfigStorage, requestProjectIdStorage } from "./db";
import { admitSql, DatabasePoolTimeoutError, SqlAdmission } from "./sql-admission";
import { tokenizeSql } from "../workflow/sql/sql-lexer";

// ─── Switches ────────────────────────────────────────────────────────────────

export type ProjectSqlRoleMode = "off" | "shadow" | "enforce";

let warnedBadMode = "";
export function projectSqlRoleMode(): ProjectSqlRoleMode {
  const raw = (process.env.PROJECT_SQL_ROLE_MODE || "off").trim().toLowerCase();
  if (raw === "off" || raw === "shadow" || raw === "enforce") return raw;
  if (warnedBadMode !== raw) {
    warnedBadMode = raw;
    logger.error(`[sql-role] PROJECT_SQL_ROLE_MODE='${raw}' is not off|shadow|enforce; treated as off`);
  }
  return "off";
}

/** null = every project. */
export function projectSqlRoleProjectIds(): Set<string> | null {
  const ids = (process.env.PROJECT_SQL_ROLE_PROJECT_IDS || "")
    .split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

export function projectSqlRoleAppliesTo(projectId: string | undefined): boolean {
  if (!projectId) return false;
  const ids = projectSqlRoleProjectIds();
  return ids === null || ids.has(projectId);
}

function intEnv(name: string, fallback: number, min: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= min ? value : fallback;
}

const MIN_SECRET_LENGTH = 32;

// ─── Role name and password (must match dypai-mcp tenant_sql_role.py) ────────

export const TENANT_ROLE_PREFIX = "tenant_";
const DB_NAME_RE = /^[a-z][a-z0-9_]{0,55}$/;
const ROLE_NAME_RE = /^tenant_[a-z][a-z0-9_]{0,55}$/;

export function tenantRoleName(dbName: string): string {
  if (typeof dbName !== "string" || !DB_NAME_RE.test(dbName)) {
    throw new ProjectSqlRoleUnavailableError("database_name_not_plain");
  }
  const role = `${TENANT_ROLE_PREFIX}${dbName}`;
  if (!ROLE_NAME_RE.test(role)) throw new ProjectSqlRoleUnavailableError("invalid_role_name");
  return role;
}

export function deriveTenantPassword(secret: string, role: string): string {
  return createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(`dypai-tenant-sql:v1:${role}`, "utf8")
    .digest("base64url");
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/**
 * Client SQL cannot run on the project role right now. Never a reason to fall
 * back to the platform connection: callers surface it as a failure.
 */
export class ProjectSqlRoleUnavailableError extends Error {
  readonly code = "PROJECT_SQL_ROLE_UNAVAILABLE";
  readonly retryable = false;
  constructor(readonly reason: string, readonly sqlstate?: string) {
    super("Database access for this project is temporarily unavailable (its SQL role is not ready). No statement was executed. Contact support if this persists.");
    this.name = "ProjectSqlRoleUnavailableError";
  }
}

// ─── Target: which database, and is it ours? ─────────────────────────────────

export type TenantTarget = { host: string; port: number; database: string; role: string; pooled: boolean };

/**
 * The tenant connection for a project's `database_url`, or null when the
 * database is not on the platform's shared cluster (an external server whose
 * stored credentials are the customer's own).
 */
export function describeTenantTarget(databaseUrl: string): TenantTarget | null {
  let url: URL;
  try { url = new URL(databaseUrl); } catch { throw new ProjectSqlRoleUnavailableError("database_url_unparseable"); }
  const settings = getSettings();
  const direct = (settings.FREE_MASTER_DB_HOST || "").toLowerCase();
  const pooler = (settings.FREE_DB_POOLER_HOST || "").toLowerCase();
  const host = url.hostname.toLowerCase();
  if (!host || (host !== direct && (!pooler || host !== pooler))) return null;
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  const role = tenantRoleName(database);
  // Same routing as the platform query pools (project-db.ts routeThroughPooler):
  // through PgBouncer when FREE_DB_POOLER_HOST is set. PgBouncer authenticates
  // the role with its auth_query (public.user_search → pg_shadow), so a role
  // with a SCRAM verifier logs in there like `postgres` does.
  const pooled = Boolean(pooler);
  return { host: pooled ? pooler : host, port: Number(url.port) || 5432, database, role, pooled };
}

// ─── Tenant pools: a second, small pool per project ──────────────────────────

interface TenantPoolEntry {
  key: string;
  sql: Sql;
  raw: Sql;
  admission: SqlAdmission;
  lastUsedAt: number;
  ready: Promise<void>;
  closing?: Promise<void>;
}

const tenantPools = new Map<string, TenantPoolEntry>();
const failures = new Map<string, { until: number; reason: string; sqlstate?: string }>();
const IDLE_EVICTION_MS = 10 * 60 * 1000;

const PRIVILEGE_CHECK_SQL = `
  SELECT current_setting('is_superuser') AS is_superuser,
         r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
         EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS has_memberships,
         r.rolname = $1 AS is_expected_role
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = session_user`;

/** Same invariant as the MCP's assert_unprivileged_session. */
async function assertUnprivilegedSession(raw: Sql, role: string): Promise<void> {
  const rows = await raw.unsafe(PRIVILEGE_CHECK_SQL, [role]);
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new ProjectSqlRoleUnavailableError("session_role_not_found");
  const privileged = row.is_superuser !== "off" || row.rolsuper || row.rolcreaterole || row.rolcreatedb
    || row.rolreplication || row.rolbypassrls || row.has_memberships;
  if (privileged) throw new ProjectSqlRoleUnavailableError("session_privileged");
  if (!row.is_expected_role) throw new ProjectSqlRoleUnavailableError("session_role_mismatch");
}

function closeTenantEntry(projectId: string, entry: TenantPoolEntry): Promise<void> {
  if (!entry.closing) entry.closing = (async () => {
    if (tenantPools.get(projectId) === entry) tenantPools.delete(projectId);
    await entry.admission.close();
    await entry.raw.end({ timeout: 5 });
  })().catch((error) => logger.warn("[sql-role] tenant pool close failed", { code: (error as any)?.code }));
  return entry.closing;
}

function evictOldestIdleTenantPool(): boolean {
  let oldest: [string, TenantPoolEntry] | undefined;
  for (const item of tenantPools) {
    if (!item[1].closing && !item[1].admission.busy && (!oldest || item[1].lastUsedAt < oldest[1].lastUsedAt)) oldest = item;
  }
  if (!oldest) return false;
  void closeTenantEntry(oldest[0], oldest[1]);
  return true;
}

const LOGIN_FAILURE_CODES = new Set(["28P01", "28000", "3D000", "08P01", "08001", "08006", "57P03", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "CONNECTION_ENDED"]);

/**
 * The project's tenant connection (admitted like the platform pools), proven
 * to be the expected, unprivileged role before any client SQL reaches it.
 */
export async function getTenantSql(projectId: string, target: TenantTarget): Promise<Sql> {
  const key = `${target.host}:${target.port}/${target.database}`;
  const existing = tenantPools.get(projectId);
  if (existing && existing.key === key && !existing.closing) {
    existing.lastUsedAt = Date.now();
    await existing.ready;
    return existing.sql;
  }
  if (existing) void closeTenantEntry(projectId, existing);

  const failure = failures.get(projectId);
  if (failure && failure.until > Date.now()) throw new ProjectSqlRoleUnavailableError(failure.reason, failure.sqlstate);

  const secret = (process.env.PROJECT_SQL_ROLE_SECRET || "").trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    failures.set(projectId, { until: Date.now() + intEnv("PROJECT_SQL_ROLE_RETRY_MS", 30_000, 0), reason: "secret_not_configured" });
    logger.error(`[sql-role] unavailable project=${projectId} reason=secret_not_configured`);
    throw new ProjectSqlRoleUnavailableError("secret_not_configured");
  }

  const maxPools = intEnv("PROJECT_SQL_ROLE_MAX_POOLS", 200, 1);
  if (tenantPools.size >= maxPools && !evictOldestIdleTenantPool()) {
    throw new DatabasePoolTimeoutError("All project SQL role pools are busy");
  }

  const settings = getSettings();
  const poolMax = intEnv("PROJECT_SQL_ROLE_POOL_MAX", 3, 1);
  const raw = postgres({
    host: target.host,
    port: target.port,
    database: target.database,
    username: target.role,
    password: deriveTenantPassword(secret, target.role),
    max: poolMax,
    idle_timeout: intEnv("PROJECT_SQL_ROLE_IDLE_TIMEOUT_S", 60, 1),
    connect_timeout: 10,
    // No startup `options`/search_path/statement_timeout: transaction-mode
    // PgBouncer rejects them. The cluster and per-database settings apply.
    ...(target.pooled ? { prepare: false } : {}),
    onnotice: () => {},
  });
  const entry: TenantPoolEntry = {
    key, raw, sql: raw, lastUsedAt: Date.now(), ready: Promise.resolve(),
    admission: new SqlAdmission(poolMax, settings.PROJECT_DB_ACQUIRE_TIMEOUT_MS, settings.PROJECT_DB_MAX_WAITING,
      () => { entry.lastUsedAt = Date.now(); }),
  };
  entry.sql = admitSql(raw, entry.admission);
  entry.ready = (async () => {
    try {
      await assertUnprivilegedSession(raw, target.role);
      failures.delete(projectId);
      logger.info(`[sql-role] tenant pool ready project=${projectId} role=${target.role} pooled=${target.pooled}`);
    } catch (error) {
      const sqlstate = String((error as any)?.code || "");
      const reason = error instanceof ProjectSqlRoleUnavailableError
        ? error.reason
        : LOGIN_FAILURE_CODES.has(sqlstate) ? "login_failed" : "session_check_failed";
      failures.set(projectId, { until: Date.now() + intEnv("PROJECT_SQL_ROLE_RETRY_MS", 30_000, 0), reason, sqlstate });
      logger.error(`[sql-role] unavailable project=${projectId} role=${target.role} reason=${reason} sqlstate=${sqlstate || "-"}`);
      void closeTenantEntry(projectId, entry);
      throw error instanceof ProjectSqlRoleUnavailableError ? error : new ProjectSqlRoleUnavailableError(reason, sqlstate);
    }
  })();
  tenantPools.set(projectId, entry);
  await entry.ready;
  return entry.sql;
}

export async function closeTenantSql(projectId: string): Promise<void> {
  const entry = tenantPools.get(projectId);
  if (entry) await closeTenantEntry(projectId, entry);
  failures.delete(projectId);
}

export function getTenantSqlStats() {
  return { tenantPools: tenantPools.size, tenantPoolFailures: failures.size };
}

setInterval(() => {
  const now = Date.now();
  for (const [projectId, entry] of tenantPools) {
    if (!entry.closing && !entry.admission.busy && now - entry.lastUsedAt > IDLE_EVICTION_MS) void closeTenantEntry(projectId, entry);
  }
  for (const [projectId, failure] of failures) if (failure.until <= now) failures.delete(projectId);
}, 60_000).unref?.();

// ─── Routing for one client-SQL surface ──────────────────────────────────────

export type TablePrivilegeCheck = { schema: string; table: string; privileges: string[] };

export interface SqlRoleShadowProbe {
  /** After a statement SUCCEEDED on the platform connection: could the tenant role have run it? */
  statement(text: string, values?: readonly unknown[]): void;
  /** Same, for engine-built CRUD on one or two tables. */
  tables(checks: TablePrivilegeCheck[]): void;
}

export interface ClientSqlRoute {
  /** The connection the client SQL must run on. */
  sql: Sql;
  role: "platform" | "tenant";
  /** Present only in shadow mode for an applicable project. */
  shadow?: SqlRoleShadowProbe;
}

export interface ClientSqlScope { projectId?: string; databaseUrl?: string }

function currentScope(): ClientSqlScope {
  return { projectId: requestProjectIdStorage.getStore(), databaseUrl: requestConfigStorage.getStore()?.database_url };
}

const notApplicableLogged = new Set<string>();

/**
 * Where a surface's client SQL runs. `platformSql` is what the surface used
 * until now. In `off` (the default) this returns it untouched and does nothing else.
 */
export async function resolveClientSql(platformSql: Sql, surface: string, scope: ClientSqlScope = currentScope()): Promise<ClientSqlRoute> {
  const mode = projectSqlRoleMode();
  if (mode === "off") return { sql: platformSql, role: "platform" };
  const { projectId, databaseUrl } = scope;
  if (!projectSqlRoleAppliesTo(projectId)) return { sql: platformSql, role: "platform" };

  let target: TenantTarget | null;
  try {
    if (!databaseUrl) throw new ProjectSqlRoleUnavailableError("no_project_database");
    target = describeTenantTarget(databaseUrl);
  } catch (error) {
    if (mode === "enforce") {
      logger.error(`[sql-role] unavailable project=${projectId} surface=${surface} reason=${(error as any)?.reason || "target"}`);
      throw error;
    }
    if (admitProbe(`${projectId}|${surface}|target`, false)) {
      logShadow("would_fail", projectId!, surface, "-", { sqlstate: "role_unavailable", detail: (error as any)?.reason || "target" });
    }
    return { sql: platformSql, role: "platform" };
  }
  if (!target) {
    // The customer's own server: its stored credentials are theirs, not ours.
    if (!notApplicableLogged.has(projectId!)) {
      notApplicableLogged.add(projectId!);
      logger.info(`[sql-role] not_applicable project=${projectId} reason=external_database`);
    }
    return { sql: platformSql, role: "platform" };
  }

  if (mode === "enforce") {
    return { sql: await getTenantSql(projectId!, target), role: "tenant" };
  }
  return { sql: platformSql, role: "platform", shadow: shadowProbe(projectId!, target, surface) };
}

/** Log a denial seen in enforce mode (the signal to watch while rolling out). */
export function noteTenantSqlError(route: ClientSqlRoute | undefined, surface: string, error: unknown, text?: string): void {
  if (route?.role !== "tenant") return;
  const code = String((error as any)?.code || "");
  if (code !== "42501" && code !== "PROJECT_SQL_ROLE_UNAVAILABLE") return;
  logger.warn(`[sql-role] denied project=${requestProjectIdStorage.getStore() || "-"} surface=${surface} sqlstate=${code} fp=${text ? fingerprint(text) : "-"} detail=${oneLine((error as any)?.message).slice(0, 160)}`);
}

// ─── Shadow probe ────────────────────────────────────────────────────────────

const ROLLBACK = Symbol("sql-role-shadow-rollback");
const probedAt = new Map<string, number>();
let inflight = 0;
const MAX_PROBED_KEYS = 10_000;

export function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function logShadow(kind: "would_fail" | "would_differ" | "unchecked" | "inconclusive", projectId: string, surface: string,
  fp: string, fields: Record<string, string | number>): void {
  const extra = Object.entries(fields).map(([k, v]) => `${k}=${k === "detail" ? oneLine(v).slice(0, 160) : v}`).join(" ");
  const line = `[sql-role] ${kind} project=${projectId} surface=${surface} fp=${fp} ${extra}`.trim();
  if (kind === "would_fail" || kind === "would_differ") logger.warn(line);
  else logger.info(line);
}

/**
 * Probe each distinct (project, surface, text) at most once per TTL, and only a
 * few at a time. A probe skipped for lack of room is not marked: the next run
 * of the same statement tries again.
 */
function admitProbe(key: string, needsConnection = true): boolean {
  const ttl = intEnv("PROJECT_SQL_ROLE_SHADOW_TTL_MS", 600_000, 0);
  const now = Date.now();
  const last = probedAt.get(key);
  if (last !== undefined && now - last < ttl) return false;
  if (needsConnection && inflight >= intEnv("PROJECT_SQL_ROLE_SHADOW_MAX_INFLIGHT", 4, 1)) return false;
  probedAt.delete(key);
  probedAt.set(key, now);
  if (probedAt.size > MAX_PROBED_KEYS) probedAt.delete(probedAt.keys().next().value!);
  return true;
}

// Statements PostgreSQL can EXPLAIN. EXPLAIN without ANALYZE plans and checks
// table, column and function privileges, and executes nothing.
const EXPLAINABLE = /^\s*(?:\(\s*)*(select|insert|update|delete|with|values|table|merge)\b/i;
// Codes that say nothing about the role: the probe's own read-only transaction,
// its timeouts, or a text the extended protocol will not take.
const INCONCLUSIVE = new Set(["25006", "57014", "55P03", "42601", "42P18", "08P01"]);

function collectRelations(node: unknown, out: Map<string, [string, string]>): void {
  if (Array.isArray(node)) { for (const item of node) collectRelations(item, out); return; }
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  if (typeof record["Relation Name"] === "string" && typeof record["Schema"] === "string") {
    const schema = record["Schema"] as string, name = record["Relation Name"] as string;
    out.set(`${schema}.${name}`, [schema, name]);
  }
  for (const value of Object.values(record)) if (value && typeof value === "object") collectRelations(value, out);
}

// A table whose RLS denies the role outright is planned as `Result (One-Time
// Filter: false)`, with no scan node naming it. So besides the relations in the
// plan, every table where RLS is active for the role and whose name appears in
// the text as an identifier is reported (a superset; it is only a log line).
const RLS_ACTIVE_TABLES_SQL = `
  SELECT n.nspname AS schema, c.relname AS rel
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity
     AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
     AND pg_catalog.row_security_active(c.oid)`;

function identifiersOf(text: string): Set<string> {
  try {
    return new Set(tokenizeSql(text).filter((t) => t.t === "word" || t.t === "qident").map((t) => t.v));
  } catch {
    return new Set();
  }
}

const RLS_SQL = `
  SELECT u.s AS schema, u.r AS rel,
         pg_catalog.row_security_active(pg_catalog.format('%I.%I', u.s, u.r)::regclass) AS rls
    FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[])) AS u(s, r)
   WHERE pg_catalog.to_regclass(pg_catalog.format('%I.%I', u.s, u.r)) IS NOT NULL`;

const TABLE_PRIVILEGES_SQL = `
  SELECT u.s AS schema, u.r AS rel, u.p AS privilege,
         CASE WHEN c.oid IS NULL THEN NULL ELSE pg_catalog.has_table_privilege(c.oid, u.p) END AS ok,
         CASE WHEN c.oid IS NULL THEN false ELSE pg_catalog.row_security_active(c.oid) END AS rls
    FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[]), pg_catalog.unnest($3::text[])) AS u(s, r, p)
    LEFT JOIN pg_catalog.pg_class c ON c.oid = pg_catalog.to_regclass(pg_catalog.format('%I.%I', u.s, u.r))`;

async function inReadOnlyRollback(sql: Sql, work: (tx: Sql) => Promise<void>): Promise<void> {
  try {
    await sql.begin("read only", async (tx) => {
      const db = tx as unknown as Sql;
      await db.unsafe("SET LOCAL statement_timeout = '2s'");
      await db.unsafe("SET LOCAL lock_timeout = '1s'");
      await work(db);
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
}

function shadowProbe(projectId: string, target: TenantTarget, surface: string): SqlRoleShadowProbe {
  const run = (key: string, fp: string, work: (tenant: Sql) => Promise<void>) => {
    if (!admitProbe(key)) return;
    inflight++;
    void (async () => {
      let tenant: Sql;
      try {
        tenant = await getTenantSql(projectId, target);
      } catch (error) {
        logShadow("would_fail", projectId, surface, fp, {
          sqlstate: "role_unavailable", detail: (error as any)?.reason || (error as any)?.code || "connect" });
        return;
      }
      try {
        await work(tenant);
      } catch (error) {
        const code = String((error as any)?.code || "unknown");
        logShadow(INCONCLUSIVE.has(code) ? "inconclusive" : "would_fail", projectId, surface, fp,
          { sqlstate: code, detail: (error as any)?.message || "" });
      }
    })().finally(() => { inflight--; });
  };

  return {
    statement(text: string, values: readonly unknown[] = []) {
      const fp = fingerprint(text);
      const key = `${projectId}|${surface}|${fp}`;
      if (!EXPLAINABLE.test(text)) {
        if (admitProbe(key, false)) logShadow("unchecked", projectId, surface, fp, { reason: "not_explainable" });
        return;
      }
      run(key, fp, (tenant) => inReadOnlyRollback(tenant, async (tx) => {
        // Extended protocol: exactly one statement, whatever the text holds.
        const plan = await tx.unsafe(`EXPLAIN (VERBOSE, FORMAT JSON) ${text}`, [...values] as any[], { simple: false } as any);
        const relations = new Map<string, [string, string]>();
        collectRelations(plan, relations);
        const rls = new Set<string>();
        if (relations.size) {
          const pairs = [...relations.values()];
          const rows = await tx.unsafe(RLS_SQL, [pairs.map((p) => p[0]), pairs.map((p) => p[1])]);
          for (const row of rows as any[]) if (row.rls) rls.add(`${row.schema}.${row.rel}`);
        }
        const names = identifiersOf(text);
        for (const row of (await tx.unsafe(RLS_ACTIVE_TABLES_SQL)) as any[]) {
          if (names.has(row.rel)) rls.add(`${row.schema}.${row.rel}`);
        }
        if (rls.size) logShadow("would_differ", projectId, surface, fp, { reason: "rls", relations: [...rls].join(",").slice(0, 200) });
      }));
    },
    tables(checks: TablePrivilegeCheck[]) {
      const flat = checks.flatMap((c) => c.privileges.map((p) => [c.schema || "public", c.table, p.toUpperCase()] as const))
        .filter(([s, t]) => typeof s === "string" && typeof t === "string" && s && t);
      if (!flat.length) return;
      const fp = fingerprint(flat.map((f) => f.join(":")).join("|"));
      run(`${projectId}|${surface}|${fp}`, fp, (tenant) => inReadOnlyRollback(tenant, async (tx) => {
        const rows = await tx.unsafe(TABLE_PRIVILEGES_SQL, [flat.map((f) => f[0]), flat.map((f) => f[1]), flat.map((f) => f[2])]);
        const denied = rows.filter((row: any) => row.ok === false).map((row: any) => `${row.privilege}:${row.schema}.${row.rel}`);
        if (denied.length) logShadow("would_fail", projectId, surface, fp, { sqlstate: "42501", detail: `table privilege ${denied.join(",")}` });
        const rls = [...new Set(rows.filter((row: any) => row.rls).map((row: any) => `${row.schema}.${row.rel}`))];
        if (rls.length) logShadow("would_differ", projectId, surface, fp, { reason: "rls", relations: rls.join(",").slice(0, 200) });
      }));
    },
  };
}

/** Tests only. */
export async function __resetProjectSqlRoleForTests(): Promise<void> {
  await Promise.all([...tenantPools.entries()].map(([id, entry]) => closeTenantEntry(id, entry)));
  tenantPools.clear(); failures.clear(); probedAt.clear(); notApplicableLogged.clear(); inflight = 0;
}

export function __shadowInflightForTests(): number { return inflight; }
