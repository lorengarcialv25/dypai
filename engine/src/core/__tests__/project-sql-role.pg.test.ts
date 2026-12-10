/**
 * Client SQL on the project's SQL role, against a REAL PostgreSQL provisioned
 * with the MCP's own provisioning script (fixtures/mcp-provision_tenant_sql_role.sql,
 * vendored from dypai-mcp ops/tenant-sql-roles/).
 *
 * Opt-in, DISPOSABLE server only (it creates and drops databases and roles):
 *   TEST_SQL_ROLE_DATABASE_URL=postgresql://postgres:<pw>@127.0.0.1:<port>/postgres
 * The server needs the `vector` and `dblink` extensions available (e.g. the
 * pgvector/pgvector:pg17 image, which ships contrib).
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import postgres from "postgres";
import { createHmac, pbkdf2Sync, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const adminUrl = process.env.TEST_SQL_ROLE_DATABASE_URL;
const SECRET = "engine-sql-role-integration-secret-0123456789";
// Optional: a PgBouncer in transaction mode with CloudNativePG's auth_query
// (auth_user cnpg_pooler_pgbouncer / POOLER_AUTH_PASSWORD) in front of the same server.
const poolerUrl = process.env.TEST_SQL_ROLE_POOLER_URL;
const POOLER_AUTH_PASSWORD = "poolerpw-local-only";

// config.ts reads these once, at import: point "the shared cluster" at the test server.
if (adminUrl) {
  process.env.FREE_MASTER_DB_HOST = new URL(adminUrl).hostname;
  process.env.FREE_DB_POOLER_HOST = "";
}

const A = { id: "11111111-1111-1111-1111-111111111111", db: "project_sqlrole_a" }; // provisioned
const B = { id: "22222222-2222-2222-2222-222222222222", db: "project_sqlrole_b" }; // no role yet
const C = { id: "33333333-3333-3333-3333-333333333333", db: "project_sqlrole_c" }; // another tenant

function dbUrl(db: string): string {
  const url = new URL(adminUrl!);
  url.pathname = `/${db}`;
  return url.toString();
}

function scramVerifier(password: string): string {
  const salt = randomBytes(16), iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** The MCP's psql script with its two psql variables bound. */
function provisioningScript(role: string, verifier: string): string {
  const file = readFileSync(join(import.meta.dir, "fixtures", "mcp-provision_tenant_sql_role.sql"), "utf8");
  const literal = (v: string) => `'${v.replace(/'/g, "''")}'`;
  return file
    .split("\n").filter((line) => !line.startsWith("\\")).join("\n")
    .replace(":'tenant_role'", literal(role))
    .replace(":'tenant_verifier'", literal(verifier));
}

async function codeOf(promise: PromiseLike<unknown>): Promise<string> {
  try { await promise; } catch (error) { return String((error as any).code); }
  return "no error";
}

describe.skipIf(!adminUrl)("client SQL on the project's SQL role (real PostgreSQL)", () => {
  let admin: postgres.Sql;
  let superA: postgres.Sql; // the platform connection to A (superuser), as the engine has today
  let superB: postgres.Sql;
  let m: typeof import("../project-sql-role");
  let helpers: typeof import("../../workflow/nodes/javascript-code/helpers");
  let storage: typeof import("../db");
  let logger: typeof import("../logger").logger;
  let tenantA: postgres.Sql;
  const warnings: string[] = [];

  const scopeA = () => ({ projectId: A.id, databaseUrl: dbUrl(A.db) });
  const scopeB = () => ({ projectId: B.id, databaseUrl: dbUrl(B.db) });
  const inProject = <T>(project: { id: string; db: string }, fn: () => Promise<T>) =>
    storage.requestProjectIdStorage.run(project.id, () =>
      storage.requestConfigStorage.run({ database_url: dbUrl(project.db) } as any, fn));
  const setMode = (mode: string, ids = "") => {
    process.env.PROJECT_SQL_ROLE_MODE = mode;
    process.env.PROJECT_SQL_ROLE_PROJECT_IDS = ids;
  };
  const settleProbes = async () => {
    for (let i = 0; i < 200 && m.__shadowInflightForTests() > 0; i++) await Bun.sleep(10);
    expect(m.__shadowInflightForTests()).toBe(0);
  };

  beforeAll(async () => {
    process.env.PROJECT_SQL_ROLE_SECRET = SECRET;
    m = await import("../project-sql-role");
    helpers = await import("../../workflow/nodes/javascript-code/helpers");
    storage = await import("../db");
    ({ logger } = await import("../logger"));
    spyOn(logger, "warn").mockImplementation(((line: string) => { warnings.push(String(line)); }) as any);

    admin = postgres(adminUrl!, { max: 1, onnotice: () => {} });
    for (const p of [A, B, C]) await admin.unsafe(`DROP DATABASE IF EXISTS ${p.db} WITH (FORCE)`);
    for (const p of [A, B, C]) await admin.unsafe(`DROP ROLE IF EXISTS tenant_${p.db}`);
    for (const role of ["service_role", "authenticated", "anon", "studio_sql", "cnpg_pooler_pgbouncer"]) {
      await admin.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
    }
    // As in CloudNativePG: the pooler's auth_user logs in (the provisioning
    // keeps CONNECT for platform logins). The password is for a local PgBouncer only.
    await admin.unsafe(`ALTER ROLE cnpg_pooler_pgbouncer LOGIN PASSWORD '${POOLER_AUTH_PASSWORD}'`);
    for (const p of [A, B, C]) await admin.unsafe(`CREATE DATABASE ${p.db}`);

    // A project database as the platform leaves it: platform schemas, the
    // pooler's auth function, customer objects created by the superuser, and
    // objects the Studio SQL editor created as `studio_sql`.
    superA = postgres(dbUrl(A.db), { max: 1, onnotice: () => {} }); // max 1: the provisioning script carries its own BEGIN/COMMIT
    await superA.unsafe(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE SCHEMA auth; CREATE SCHEMA system; CREATE SCHEMA storage;
      CREATE TABLE auth.users (id text PRIMARY KEY, email text);
      INSERT INTO auth.users VALUES ('u1', 'u1@example.test');
      CREATE TABLE system.credentials (id serial PRIMARY KEY, name text, data_encrypted text);
      CREATE TABLE system.endpoints (id serial PRIMARY KEY, name text);
      CREATE TABLE storage.objects (id serial PRIMARY KEY, name text);
      CREATE FUNCTION public.user_search(uname text) RETURNS TABLE (usename name, passwd text)
        LANGUAGE sql SECURITY DEFINER AS 'SELECT usename, passwd FROM pg_catalog.pg_shadow WHERE usename=$1;';
      REVOKE ALL ON FUNCTION public.user_search(text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION public.user_search(text) TO cnpg_pooler_pgbouncer;

      CREATE TABLE public.orders (id serial PRIMARY KEY, user_id text, total numeric NOT NULL, created_at timestamptz DEFAULT now());
      CREATE TABLE public.order_audit (id bigserial PRIMARY KEY, order_id int, note text);
      CREATE FUNCTION public.audit_order() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO public.order_audit(order_id, note) VALUES (NEW.id, 'created'); RETURN NEW; END $$;
      CREATE TRIGGER orders_audit AFTER INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION public.audit_order();
      CREATE FUNCTION public.order_total(uid text) RETURNS numeric LANGUAGE sql STABLE
        AS 'SELECT coalesce(sum(total), 0) FROM public.orders WHERE user_id = uid';
      CREATE TABLE public.docs (id serial PRIMARY KEY, body text, embedding vector(3));
      CREATE TABLE public.notes (id serial PRIMARY KEY, owner text, body text);
      ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
      CREATE POLICY notes_owner ON public.notes TO authenticated USING (owner = current_setting('request.jwt.claim.sub', true));
      INSERT INTO public.notes (owner, body) VALUES ('u1', 'a'), ('u2', 'b');

      GRANT USAGE, CREATE ON SCHEMA public TO studio_sql;
      SET ROLE studio_sql;
      CREATE TABLE public.studio_tasks (id serial PRIMARY KEY, title text NOT NULL);
      CREATE TABLE public.studio_counters (id serial PRIMARY KEY, n int);
      CREATE TABLE public.studio_private (id serial PRIMARY KEY, owner text, body text);
      ALTER TABLE public.studio_private ENABLE ROW LEVEL SECURITY;
      CREATE POLICY studio_private_owner ON public.studio_private TO authenticated USING (true);
      INSERT INTO public.studio_private (owner, body) VALUES ('u1', 'x');
      INSERT INTO public.studio_tasks (title) VALUES ('first');
      RESET ROLE;
      -- The customer's SECURITY DEFINER function over a Studio table (the
      -- 2026-11-30 regression): it becomes the tenant's at provisioning.
      CREATE FUNCTION public.count_tasks() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = public
        AS 'SELECT count(*) FROM public.studio_tasks';
    `);

    for (const p of [A, C]) {
      const role = `tenant_${p.db}`;
      const conn = p === A ? superA : postgres(dbUrl(p.db), { max: 1, onnotice: () => {} });
      if (p === C) await conn.unsafe("CREATE SCHEMA system");
      await conn.unsafe(provisioningScript(role, scramVerifier(m.deriveTenantPassword(SECRET, role))));
      if (p === C) await conn.end();
    }
    // What production did on the migrated databases for Studio-owned tables.
    await superA.unsafe(`
      GRANT ALL ON ALL TABLES IN SCHEMA public TO tenant_${A.db};
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO tenant_${A.db};
      ALTER DEFAULT PRIVILEGES FOR ROLE studio_sql IN SCHEMA public GRANT ALL ON TABLES TO tenant_${A.db};
      REVOKE ALL ON SEQUENCE public.studio_counters_id_seq FROM tenant_${A.db};
    `);
    superB = postgres(dbUrl(B.db), { max: 1, onnotice: () => {} });
    await superB.unsafe("CREATE TABLE public.items (id serial PRIMARY KEY, name text)");

    setMode("enforce", `${A.id},${B.id}`);
    const route = await m.resolveClientSql(superA as any, "test", scopeA());
    tenantA = route.sql as any;
    // Safety: the escalation tests below run dangerous SQL. If routing ever
    // handed back the superuser connection (e.g. config.ts was imported by
    // another test file in this process before FREE_MASTER_DB_HOST was set),
    // stop here instead of running them as superuser.
    const [who] = await tenantA`SELECT current_setting('is_superuser') AS su`;
    if (route.role !== "tenant" || who.su !== "off") {
      throw new Error("refusing to run: the client-SQL connection is not the unprivileged tenant role (run this file in its own process)");
    }
  });

  afterAll(async () => {
    if (!admin) return;
    await m?.__resetProjectSqlRoleForTests();
    await Promise.all([superA, superB].filter(Boolean).map((c) => c.end()));
    for (const p of [A, B, C]) await admin.unsafe(`DROP DATABASE IF EXISTS ${p.db} WITH (FORCE)`);
    for (const p of [A, B, C]) await admin.unsafe(`DROP ROLE IF EXISTS tenant_${p.db}`);
    await admin.end();
  });

  describe("enforce", () => {
    it("runs as the project's role, which holds no administrative power", async () => {
      const [row] = await tenantA.unsafe(`SELECT session_user::text AS s, current_user::text AS c,
        current_setting('is_superuser') AS su, (SELECT rolbypassrls FROM pg_roles WHERE rolname = session_user) AS bypass`);
      expect(row).toEqual({ s: `tenant_${A.db}`, c: `tenant_${A.db}`, su: "off", bypass: false });
    });

    it("PostgreSQL denies the incident's escalations even with the SQL guard out of the way", async () => {
      const { runUserSql } = await import("../../workflow/sql/sql-guard");
      const denied: Record<string, string> = {
        copyProgram: "COPY (SELECT 1) TO PROGRAM 'id'",
        copyServerFile: "COPY (SELECT 1) TO '/tmp/dypai-sql-role-test'",
        readFile: "SELECT pg_read_file('/etc/passwd')",
        lsDir: "SELECT pg_ls_dir('.')",
        dblink: "CREATE EXTENSION dblink",
        alterOtherRole: "ALTER ROLE postgres PASSWORD 'pwned'",
        makeMeSuperuser: "ALTER ROLE CURRENT_USER SUPERUSER",
        createRole: "CREATE ROLE intruder LOGIN SUPERUSER",
        doExecute: "DO $$ BEGIN EXECUTE 'COPY (SELECT 1) TO PROGRAM ''id'''; END $$",
        doResetRole: "DO $$ BEGIN RESET ROLE; EXECUTE 'COPY (SELECT 1) TO PROGRAM ''id'''; END $$",
        setRole: "SET ROLE postgres",
        setRoleService: "SET ROLE service_role",
        shadowCatalog: "SELECT rolpassword FROM pg_authid",
        cFunction: "CREATE FUNCTION public.evil() RETURNS int LANGUAGE c AS 'libc', 'getpid'",
        alterSystem: "ALTER SYSTEM SET log_statement = 'none'",
        writeAuth: "UPDATE auth.users SET email = 'x@evil.test'",
        writeSystem: "INSERT INTO system.endpoints (name) VALUES ('planted')",
        credentialBlob: "SELECT data_encrypted FROM system.credentials",
        poolerAuthFunction: "SELECT * FROM public.user_search('postgres')",
      };
      const codes: Record<string, string> = {};
      for (const [name, query] of Object.entries(denied)) codes[name] = await codeOf(runUserSql(tenantA, query));
      expect(codes).toEqual(Object.fromEntries(Object.keys(denied).map((name) => [name, "42501"])));
      // Nothing above changed anything.
      expect((await superA`SELECT email FROM auth.users WHERE id = 'u1'`)[0].email).toBe("u1@example.test");
      expect((await superA`SELECT count(*)::int AS n FROM system.endpoints`)[0].n).toBe(0);
    });

    it("the role's credentials do not open another project's database", async () => {
      const role = `tenant_${A.db}`;
      const url = new URL(adminUrl!);
      const other = postgres({ host: url.hostname, port: Number(url.port), database: C.db, username: role,
        password: m.deriveTenantPassword(SECRET, role), max: 1, onnotice: () => {} });
      expect(await codeOf(other`SELECT 1`)).toBe("42501");
      await other.end();
    });

    it("what apps legitimately do keeps working", async () => {
      // CRUD with RETURNING, a trigger writing another table, a function.
      const [order] = await tenantA`INSERT INTO public.orders (user_id, total) VALUES ('u1', 12.5) RETURNING id, total`;
      expect(Number(order.total)).toBe(12.5);
      expect((await tenantA`SELECT note FROM public.order_audit WHERE order_id = ${order.id}`)[0].note).toBe("created");
      expect(Number((await tenantA`SELECT public.order_total('u1') AS t`)[0].t)).toBe(12.5);
      await tenantA`UPDATE public.orders SET total = 20 WHERE id = ${order.id}`;
      expect((await tenantA`DELETE FROM public.orders WHERE id = ${order.id} RETURNING id`).length).toBe(1);
      // Tables the Studio editor created (owned by studio_sql, granted to the tenant).
      const [task] = await tenantA`INSERT INTO public.studio_tasks (title) VALUES ('second') RETURNING id`;
      expect((await tenantA`UPDATE public.studio_tasks SET title = '2nd' WHERE id = ${task.id} RETURNING title`)[0].title).toBe("2nd");
      // The customer's SECURITY DEFINER function, now the tenant's, reading a Studio table.
      expect(Number((await tenantA`SELECT public.count_tasks() AS n`)[0].n)).toBe(2);
      // Transactions: rollback and commit.
      await codeOf(tenantA.begin(async (tx) => {
        await tx`INSERT INTO public.studio_tasks (title) VALUES ('rolled back')`;
        throw Object.assign(new Error("abort"), { code: "TEST_ABORT" });
      }));
      await tenantA.begin(async (tx) => { await tx`INSERT INTO public.studio_tasks (title) VALUES ('committed')`; });
      expect((await tenantA`SELECT title FROM public.studio_tasks ORDER BY id`).map((r: any) => r.title))
        .toEqual(["first", "2nd", "committed"]);
      // pgvector.
      await tenantA`INSERT INTO public.docs (body, embedding) VALUES ('a', '[1,2,3]'), ('b', '[9,9,9]')`;
      expect((await tenantA.unsafe("SELECT body FROM public.docs ORDER BY embedding <-> '[1,2,2]' LIMIT 1"))[0].body).toBe("a");
      // Platform tables stay readable (joins to auth.users), as for the MCP.
      expect((await tenantA`SELECT count(*)::int AS n FROM auth.users`)[0].n).toBe(1);
      // DDL in its own schema (the admin SQL route allows it today).
      await tenantA.unsafe("CREATE TABLE public.tenant_made (id int)");
      await tenantA.unsafe("DROP TABLE public.tenant_made");
    });

    it("RLS: on the tables the role owns nothing changes; on Studio-owned ones it starts to apply", async () => {
      // Today the superuser ignores RLS everywhere. The owner bypasses its own
      // table's RLS too (unless FORCE), so tables the tenant owns read the same…
      expect((await tenantA`SELECT count(*)::int AS n FROM public.notes`)[0].n).toBe(2);
      // …but a Studio-owned table with RLS on is filtered for the tenant. This is
      // the behaviour change shadow mode reports as `would_differ reason=rls`.
      expect((await superA`SELECT count(*)::int AS n FROM public.studio_private`)[0].n).toBe(1);
      expect((await tenantA`SELECT count(*)::int AS n FROM public.studio_private`)[0].n).toBe(0);
    });

    it("the dypai_database query action and ctx.db run on the role", async () => {
      const { DypaiDatabaseQueryNode } = await import("../../workflow/nodes/dypai-database/actions/query");
      const { mockContext } = await import("../../workflow/nodes/__tests__/helpers");
      const ctx = mockContext({ query: "INSERT INTO public.orders (user_id, total) VALUES (${current_user_id}, ${input.total}) RETURNING user_id, session_user::text AS who" },
        { initialData: { total: 7 } });
      ctx.sql = tenantA as any;
      const rows: any = await DypaiDatabaseQueryNode.run(ctx);
      expect(rows[0]).toEqual({ user_id: "test-user", who: `tenant_${A.db}` });

      const db = helpers.createSandboxHelpers({ sql: superA as any, storageClient: {} as any, dbSurface: "test.db" }).db;
      const who = await inProject(A, () => db.query("SELECT session_user::text AS who"));
      expect(who).toEqual([{ who: `tenant_${A.db}` }]);
      const inserted = await inProject(A, () => db.insert("studio_tasks", { title: "from code" }));
      expect((inserted as any[])[0].title).toBe("from code");
    });

    it("a listed project without its role fails closed: nothing runs as superuser", async () => {
      const db = helpers.createSandboxHelpers({ sql: superB as any, storageClient: {} as any, dbSurface: "test.db" }).db;
      let error: any;
      try { await inProject(B, () => db.query("INSERT INTO public.items (name) VALUES ('x') RETURNING id")); } catch (e) { error = e; }
      expect(error?.code).toBe("PROJECT_SQL_ROLE_UNAVAILABLE");
      expect(error?.reason).toBe("login_failed");
      expect((await superB`SELECT count(*)::int AS n FROM public.items`)[0].n).toBe(0);
      // Cached for a while: no reconnection storm, same failure.
      expect(await codeOf(m.resolveClientSql(superB as any, "test", scopeB()))).toBe("PROJECT_SQL_ROLE_UNAVAILABLE");
    });

    it("a wrong secret fails closed too", async () => {
      await m.__resetProjectSqlRoleForTests();
      process.env.PROJECT_SQL_ROLE_SECRET = "a-different-secret-that-is-long-enough-000";
      try {
        expect(await codeOf(m.resolveClientSql(superA as any, "test", scopeA()))).toBe("PROJECT_SQL_ROLE_UNAVAILABLE");
      } finally {
        process.env.PROJECT_SQL_ROLE_SECRET = SECRET;
        await m.__resetProjectSqlRoleForTests();
        tenantA = (await m.resolveClientSql(superA as any, "test", scopeA())).sql as any;
      }
    });

    it("a project outside the list keeps the platform connection", async () => {
      setMode("enforce", B.id);
      try {
        const route = await m.resolveClientSql(superA as any, "test", scopeA());
        expect(route.role).toBe("platform");
        expect((await route.sql`SELECT session_user::text AS s`)[0].s).toBe("postgres");
      } finally {
        setMode("enforce", `${A.id},${B.id}`);
      }
    });

    it("known blind spot of EXPLAIN: sequence USAGE is checked only at execution", async () => {
      // studio_counters' sequence was not granted: the insert fails in enforce…
      expect(await codeOf(tenantA`INSERT INTO public.studio_counters (n) VALUES (1)`)).toBe("42501");
      // …and the shadow probe (EXPLAIN) does not see it; the production
      // measurement checks sequences separately.
      setMode("shadow", A.id);
      try {
        warnings.length = 0;
        const route = await m.resolveClientSql(superA as any, "test", scopeA());
        await route.sql.unsafe("INSERT INTO public.studio_counters (n) VALUES (1)");
        route.shadow!.statement("INSERT INTO public.studio_counters (n) VALUES (1)");
        await settleProbes();
        expect(warnings.filter((w) => w.includes("would_fail"))).toEqual([]);
      } finally {
        setMode("enforce", `${A.id},${B.id}`);
      }
    });
  });

  describe("shadow", () => {
    it("executes once on the platform connection and reports what the role could not have done", async () => {
      setMode("shadow", `${A.id},${B.id}`);
      try {
        warnings.length = 0;
        const db = helpers.createSandboxHelpers({ sql: superA as any, storageClient: {} as any, dbSurface: "test.db" }).db;
        const route = await m.resolveClientSql(superA as any, "test.db", scopeA());
        expect(route.role).toBe("platform");

        // A write the role may not do: runs ONCE (as today), probe only plans it.
        const write = "INSERT INTO system.endpoints (name) VALUES ($1) RETURNING id";
        await route.sql.unsafe(write, ["shadowed"]);
        route.shadow!.statement(write, ["shadowed"]);
        // A read filtered by RLS for the role.
        await inProject(A, () => db.query("SELECT * FROM public.studio_private"));
        // Legitimate: no report.
        await inProject(A, () => db.query("SELECT id FROM public.orders WHERE user_id = $1", ["u1"]));
        // Engine-built CRUD on a platform table.
        route.shadow!.tables([{ schema: "auth", table: "users", privileges: ["UPDATE"] }]);
        // DDL cannot be planned: reported as unchecked, never executed twice.
        route.shadow!.statement("CREATE TABLE public.never_created (id int)");
        await settleProbes();

        expect((await superA`SELECT count(*)::int AS n FROM system.endpoints WHERE name = 'shadowed'`)[0].n).toBe(1);
        expect((await superA`SELECT to_regclass('public.never_created') IS NULL AS absent`)[0].absent).toBe(true);
        const fails = warnings.filter((w) => w.startsWith("[sql-role] would_fail"));
        expect(fails.length).toBe(2);
        expect(fails.some((w) => w.includes("sqlstate=42501") && w.includes("permission denied for table endpoints"))).toBe(true);
        expect(fails.some((w) => w.includes("UPDATE:auth.users"))).toBe(true);
        const differs = warnings.filter((w) => w.startsWith("[sql-role] would_differ"));
        expect(differs.length).toBe(1);
        expect(differs[0]).toContain("reason=rls");
        expect(differs[0]).toContain("public.studio_private");
        expect(differs[0]).toContain(`project=${A.id}`);
        expect(differs[0]).toContain("surface=test.db");

        // Each distinct statement is probed once per TTL.
        warnings.length = 0;
        route.shadow!.statement(write, ["shadowed"]);
        await settleProbes();
        expect(warnings).toEqual([]);
      } finally {
        setMode("enforce", `${A.id},${B.id}`);
      }
    });

    it("a project without its role is reported, and its SQL still runs as today", async () => {
      setMode("shadow", `${A.id},${B.id}`);
      try {
        await m.__resetProjectSqlRoleForTests();
        warnings.length = 0;
        const db = helpers.createSandboxHelpers({ sql: superB as any, storageClient: {} as any, dbSurface: "test.db" }).db;
        const rows = await inProject(B, () => db.query("INSERT INTO public.items (name) VALUES ('kept') RETURNING name"));
        expect(rows).toEqual([{ name: "kept" }]);
        await settleProbes();
        expect(warnings.some((w) => w.startsWith("[sql-role] would_fail") && w.includes("sqlstate=role_unavailable"))).toBe(true);
      } finally {
        setMode("enforce", `${A.id},${B.id}`);
        tenantA = (await m.resolveClientSql(superA as any, "test", scopeA())).sql as any;
      }
    });
  });
  describe.skipIf(!poolerUrl)("through PgBouncer, as production routes project pools", () => {
    it("the role logs in via auth_query (SCRAM) in transaction mode and stays unprivileged", async () => {
      const u = new URL(poolerUrl!);
      const viaPooler = { host: u.hostname, port: Number(u.port), database: A.db, role: `tenant_${A.db}`, pooled: true };
      await m.closeTenantSql(A.id);
      const sql = await m.getTenantSql(A.id, viaPooler);
      expect((await sql`SELECT session_user::text AS s, current_setting('is_superuser') AS su`)[0])
        .toEqual({ s: `tenant_${A.db}`, su: "off" });
      expect(await codeOf(sql.unsafe("COPY (SELECT 1) TO PROGRAM 'id'"))).toBe("42501");
      const ids = await sql.begin(async (tx) => {
        const [row] = await tx`INSERT INTO public.orders (user_id, total) VALUES (${"pooled"}, ${3}) RETURNING id`;
        return tx`SELECT id FROM public.orders WHERE id = ${row.id}`;
      });
      expect(ids.length).toBe(1);
      // A wrong password is refused by the pooler: fail closed.
      await m.closeTenantSql(A.id);
      process.env.PROJECT_SQL_ROLE_SECRET = "a-different-secret-that-is-long-enough-000";
      try {
        expect(await codeOf(m.getTenantSql(A.id, viaPooler))).toBe("PROJECT_SQL_ROLE_UNAVAILABLE");
      } finally {
        process.env.PROJECT_SQL_ROLE_SECRET = SECRET;
        await m.closeTenantSql(A.id);
      }
    });
  });
});
