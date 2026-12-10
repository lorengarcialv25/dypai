import { afterEach, beforeAll, describe, expect, it } from "bun:test";

// config.ts reads the environment once, at import.
process.env.FREE_MASTER_DB_HOST = "dypai-postgres-free-rw";
process.env.FREE_DB_POOLER_HOST = "dypai-postgres-free-pooler-rw";

let m: typeof import("../project-sql-role");
let crudPrivilegeChecks: typeof import("../../workflow/nodes/dypai-database/index").crudPrivilegeChecks;

beforeAll(async () => {
  m = await import("../project-sql-role");
  ({ crudPrivilegeChecks } = await import("../../workflow/nodes/dypai-database/index"));
});

const SWITCHES = ["PROJECT_SQL_ROLE_MODE", "PROJECT_SQL_ROLE_PROJECT_IDS", "PROJECT_SQL_ROLE_SECRET"];
afterEach(async () => {
  for (const name of SWITCHES) delete process.env[name];
  await m.__resetProjectSqlRoleForTests();
});

const PROJECT = "00000000-0000-0000-0000-000000000001";
const DB = "project_00000000_0000_0000_0000_000000000001";
const SHARED_URL = `postgresql://postgres:superpass@dypai-postgres-free-rw:5432/${DB}`;
// Any object stands for the platform connection: in `off` it must come back untouched.
const platform = { platform: true } as any;

describe("switches", () => {
  it("defaults to off and treats an unknown value as off", () => {
    expect(m.projectSqlRoleMode()).toBe("off");
    process.env.PROJECT_SQL_ROLE_MODE = "ENFORCE";
    expect(m.projectSqlRoleMode()).toBe("enforce");
    process.env.PROJECT_SQL_ROLE_MODE = "enforced";
    expect(m.projectSqlRoleMode()).toBe("off");
  });

  it("an empty project list means every project; a list narrows it", () => {
    expect(m.projectSqlRoleAppliesTo(PROJECT)).toBe(true);
    process.env.PROJECT_SQL_ROLE_PROJECT_IDS = ` other , ${PROJECT}`;
    expect(m.projectSqlRoleAppliesTo(PROJECT)).toBe(true);
    expect(m.projectSqlRoleAppliesTo("someone-else")).toBe(false);
    expect(m.projectSqlRoleAppliesTo(undefined)).toBe(false);
  });
});

describe("role name and password match the MCP (tenant_sql_role.py)", () => {
  it("builds tenant_<database> and refuses anything that is not a plain identifier", () => {
    expect(m.tenantRoleName(DB)).toBe(`tenant_${DB}`);
    for (const bad of ["Project_x", "project-x", "project_x;drop", "", "1project", "p".repeat(57)]) {
      expect(() => m.tenantRoleName(bad)).toThrow(m.ProjectSqlRoleUnavailableError);
    }
  });

  it("derives the same password as derive_tenant_password", () => {
    // python3: base64.urlsafe_b64encode(hmac.new(secret, b"dypai-tenant-sql:v1:" + role, sha256).digest()).rstrip("=")
    expect(m.deriveTenantPassword("0123456789abcdef0123456789abcdef-test-secret",
      "tenant_project_00000000_0000_0000_0000_000000000001")).toBe("PJIPylv_nYkx0WtjN0lti6ShWQcxAC9-Wrod9X9p-tU");
  });
});

describe("target", () => {
  it("only databases on the shared cluster get the tenant role, routed like the platform pools", () => {
    expect(m.describeTenantTarget(SHARED_URL)).toEqual({
      host: "dypai-postgres-free-pooler-rw", port: 5432, database: DB, role: `tenant_${DB}`, pooled: true,
    });
    expect(m.describeTenantTarget(`postgresql://u:p@db.customer.example:5432/${DB}`)).toBeNull();
  });
});

describe("resolveClientSql", () => {
  it("off: returns the platform connection untouched, whatever else is configured", async () => {
    process.env.PROJECT_SQL_ROLE_PROJECT_IDS = PROJECT;
    const route = await m.resolveClientSql(platform, "test", { projectId: PROJECT, databaseUrl: SHARED_URL });
    expect(route).toEqual({ sql: platform, role: "platform" });
  });

  it("a project outside the list behaves as off in every mode", async () => {
    process.env.PROJECT_SQL_ROLE_PROJECT_IDS = "another-project";
    for (const mode of ["shadow", "enforce"]) {
      process.env.PROJECT_SQL_ROLE_MODE = mode;
      const route = await m.resolveClientSql(platform, "test", { projectId: PROJECT, databaseUrl: SHARED_URL });
      expect(route).toEqual({ sql: platform, role: "platform" });
    }
  });

  it("enforce fails closed without the secret: never the platform connection", async () => {
    process.env.PROJECT_SQL_ROLE_MODE = "enforce";
    let error: any;
    try { await m.resolveClientSql(platform, "test", { projectId: PROJECT, databaseUrl: SHARED_URL }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(m.ProjectSqlRoleUnavailableError);
    expect(error.code).toBe("PROJECT_SQL_ROLE_UNAVAILABLE");
    expect(error.reason).toBe("secret_not_configured");
  });

  it("enforce fails closed when the project database is unknown or not a plain name", async () => {
    process.env.PROJECT_SQL_ROLE_MODE = "enforce";
    process.env.PROJECT_SQL_ROLE_SECRET = "x".repeat(40);
    for (const databaseUrl of [undefined, "postgresql://postgres:p@dypai-postgres-free-rw:5432/Bad-Name"]) {
      let error: any;
      try { await m.resolveClientSql(platform, "test", { projectId: PROJECT, databaseUrl }); } catch (e) { error = e; }
      expect(error?.code).toBe("PROJECT_SQL_ROLE_UNAVAILABLE");
    }
  });

  it("an external database keeps its own stored credentials in enforce", async () => {
    process.env.PROJECT_SQL_ROLE_MODE = "enforce";
    const route = await m.resolveClientSql(platform, "test",
      { projectId: PROJECT, databaseUrl: `postgresql://u:p@db.customer.example:5432/${DB}` });
    expect(route).toEqual({ sql: platform, role: "platform" });
  });

  it("shadow keeps the platform connection and hands out a probe", async () => {
    process.env.PROJECT_SQL_ROLE_MODE = "shadow";
    const route = await m.resolveClientSql(platform, "test", { projectId: PROJECT, databaseUrl: SHARED_URL });
    expect(route.sql).toBe(platform);
    expect(route.role).toBe("platform");
    expect(typeof route.shadow?.statement).toBe("function");
  });
});

describe("CRUD privilege checks used by the shadow probe", () => {
  it("maps every legacy and canonical write to the privileges PostgreSQL will check", () => {
    expect(crudPrivilegeChecks("select", { table_name: "orders" })).toEqual([{ schema: "public", table: "orders", privileges: ["SELECT"] }]);
    expect(crudPrivilegeChecks("upsert", { schema_name: "app", table_name: "t" })).toEqual([{ schema: "app", table: "t", privileges: ["INSERT", "UPDATE", "SELECT"] }]);
    expect(crudPrivilegeChecks("copy_to", { source_table: "a", target_table: "b" })).toEqual([
      { schema: "public", table: "a", privileges: ["SELECT"] }, { schema: "public", table: "b", privileges: ["INSERT"] }]);
    expect(crudPrivilegeChecks("mutation", { table: "t", insert: {}, on_conflict: { columns: ["id"] } }))
      .toEqual([{ schema: "public", table: "t", privileges: ["INSERT", "UPDATE", "SELECT"] }]);
    expect(crudPrivilegeChecks("mutation", { table: "t", delete: true })).toEqual([{ schema: "public", table: "t", privileges: ["DELETE", "SELECT"] }]);
    expect(crudPrivilegeChecks("query", { query: "SELECT 1" })).toEqual([]);
  });
});
