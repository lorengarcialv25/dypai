/**
 * Real PostgreSQL + Better Auth regression gate. Use a disposable LOCAL database:
 * AUTH_PROVISIONING_TEST_DATABASE_URL=postgres://...@127.0.0.1:PORT/auth_provisioning_test
 * bun test src/core/__tests__/admin-provisioning.integration.test.ts
 * This fixture replaces auth/system schemas in that explicitly named test DB.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { createRequire } from "node:module";
const { Pool } = createRequire(import.meta.url)("pg");
import { betterAuth } from "better-auth";
import { DypaiAuthNode } from "../../workflow/nodes/dypai-auth";
import { WorkflowContext } from "../../workflow/context";
import { provisionAuthUser, type ProvisioningInput, type ProvisioningPrincipal } from "../admin-provisioning";

const databaseUrl = process.env.AUTH_PROVISIONING_TEST_DATABASE_URL;
const provisioningMigration = readFileSync(new URL("../../../sql/project-migrations/20260922-auth-provisioning.sql", import.meta.url), "utf8");
if (databaseUrl) {
  const target = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(target.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
    || target.pathname !== "/auth_provisioning_test"
    || target.search) {
    throw new Error("Provisioning integration tests require a disposable localhost /auth_provisioning_test database without URL options.");
  }
}

describe.skipIf(!databaseUrl)("administrative provisioning — real PostgreSQL and Better Auth", () => {
  let sql: ReturnType<typeof postgres>;
  let authPool: InstanceType<typeof Pool>;
  const actor: ProvisioningPrincipal = { kind: "user", userId: "admin-test-user" };
  const input = (overrides: Partial<ProvisioningInput> = {}): ProvisioningInput => ({
    email: "employee@example.test", password: "Valid-test-password-42", name: "Test Employee",
    role: "viewer", idempotencyKey: "create-employee-001", ...overrides,
  });
  const create = (data = input(), principal: ProvisioningPrincipal = actor, scope = "create-workspace-account") =>
    provisionAuthUser(sql, principal, data, scope);

  beforeAll(async () => {
    sql = postgres(databaseUrl!, { max: 6, onnotice: () => {} });
    await sql.unsafe(`
      DROP SCHEMA IF EXISTS auth CASCADE;
      DROP SCHEMA IF EXISTS system CASCADE;
      CREATE SCHEMA auth;
      CREATE SCHEMA system;
      CREATE TABLE system.roles (name text PRIMARY KEY, permissions jsonb NOT NULL DEFAULT '{}');
      CREATE TABLE system.auth_config (id text PRIMARY KEY, password_min_length integer NOT NULL, allow_public_signup boolean NOT NULL DEFAULT false);
      CREATE TABLE auth."user" (
        id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
        "emailVerified" boolean NOT NULL DEFAULT false, image text,
        "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL,
        role text NOT NULL DEFAULT 'viewer', metadata text, banned boolean NOT NULL DEFAULT false,
        "banReason" text, "banExpires" timestamptz
      );
      CREATE TABLE auth.account (
        id text PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL,
        "userId" text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
        password text, "accessToken" text, "refreshToken" text, "idToken" text,
        "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, scope text,
        "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL
      );
      CREATE TABLE auth.session (
        id text PRIMARY KEY, "expiresAt" timestamptz NOT NULL, token text NOT NULL UNIQUE,
        "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL,
        "ipAddress" text, "userAgent" text,
        "userId" text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE
      );
      CREATE TABLE auth.verification (
        id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, "expiresAt" timestamptz NOT NULL,
        "createdAt" timestamptz, "updatedAt" timestamptz
      );
    `);
    await sql.unsafe(provisioningMigration);
    authPool = new Pool({ connectionString: databaseUrl!, options: "-c search_path=auth,public", max: 2 });
  });

  beforeEach(async () => {
    await sql.unsafe(`
      TRUNCATE auth."user", auth.account, auth.session, auth.verification,
        system.roles, system.auth_config, system.auth_provisioning_requests CASCADE;
      INSERT INTO system.roles (name, permissions) VALUES ('admin', '{"manage_users":true}'), ('viewer', '{}'), ('editor', '{}');
      INSERT INTO system.auth_config (id, password_min_length) VALUES ('default', 8);
      INSERT INTO auth."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
        VALUES ('admin-test-user', 'Admin Test', 'admin@example.test', true, 'admin', now(), now());
    `);
  });

  afterAll(async () => {
    await authPool?.end();
    await sql?.end();
  });

  for (const allowSignup of [false, true]) {
    test(`admin provisioning and actual password login work with public signup ${allowSignup ? "open" : "closed"}`, async () => {
      await sql`UPDATE system.auth_config SET allow_public_signup = ${allowSignup}`;
      const auth = betterAuth({
        database: authPool,
        baseURL: "http://localhost:3099", basePath: "/api/v0/auth",
        secret: "local-integration-test-secret-at-least-32-characters",
        emailAndPassword: { enabled: true, disableSignUp: !allowSignup, minPasswordLength: 8 },
        advanced: { disableCSRFCheck: true },
        rateLimit: { enabled: false },
      });
      const signup = await auth.handler(new Request("http://localhost:3099/api/v0/auth/sign-up/email", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Public Test", email: "public@example.test", password: "Valid-public-password-42" }),
      }));
      expect(signup.ok).toBe(allowSignup);
      const result = await create(input({ email: " Employee@Example.Test " }));
      expect(result.id).toBeTruthy();
      expect(result.role).toBe("viewer");
      const login = await auth.handler(new Request("http://localhost:3099/api/v0/auth/sign-in/email", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: input().email, password: input().password }),
      }));
      expect(login.status).toBe(200);
      const session = await login.json() as any;
      expect(session.user.id).toBe(result.id);
      expect(session.token).toBeTruthy();
      const [record] = await sql`SELECT u.role, a."accountId", a.password FROM auth."user" u JOIN auth.account a ON a."userId" = u.id WHERE u.id = ${result.id}`;
      expect(record!.role).toBe("viewer");
      expect(record!.accountId).toBe(result.id);
      expect(record!.password).not.toBe(input().password);
    });
  }

  test("HTTP admin/users preserves SDK response, idempotency, validation and anonymous denial", async () => {
    const [{ default: admin }, { requestSqlStorage, requestConfigStorage }, { createServiceRoleToken }] = await Promise.all([
      import("../../routers/admin"), import("../db"), import("../security"),
    ]);
    const config = {
      project_id: "auth-provisioning-local-test", database_url: databaseUrl!,
      jwt_secret: "local-provisioning-api-integration-secret-at-least-32-characters",
    } as any;
    const request = (payload: Record<string, unknown>, authenticated = true) =>
      requestSqlStorage.run(sql, () => requestConfigStorage.run(config, () => {
        const headers: Record<string, string> = {
          "Content-Type": "application/json", "Idempotency-Key": "api-create-account-001",
        };
        if (authenticated) headers.Authorization = `Bearer ${createServiceRoleToken()}`;
        return admin.request("/users", { method: "POST", headers, body: JSON.stringify(payload) });
      }));
    const payload = {
      email: "api-employee@example.test", password: "Valid-api-password-42",
      user_metadata: { name: "API Employee" }, app_metadata: { role: "viewer" },
    };
    const first = await request(payload);
    expect(first.status).toBe(200);
    const created = await first.json() as any;
    expect(created.id).toBeTruthy();
    expect(created.app_metadata).toEqual({ role: "viewer" });
    expect(created.user_metadata).toEqual({ name: "API Employee" });
    expect(created.email).toBe(payload.email);
    expect(created.email_confirmed_at).toBeTruthy();
    expect(JSON.stringify(created)).not.toContain(payload.password);
    const replay = await request(payload);
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).id).toBe(created.id);
    expect(await sql`SELECT id FROM auth.account`).toHaveLength(1);
    const invalidEmail = "invalid-api-employee@example.test";
    const invalid = await request({ ...payload, email: invalidEmail, password: "" });
    expect(invalid.status).toBe(400);
    expect(await sql`SELECT id FROM auth."user" WHERE email = ${invalidEmail}`).toHaveLength(0);
    const anonymousEmail = "anonymous-api-employee@example.test";
    const anonymous = await request({ ...payload, email: anonymousEmail }, false);
    expect(anonymous.status).toBe(401);
    expect(await sql`SELECT id FROM auth."user" WHERE email = ${anonymousEmail}`).toHaveLength(0);
  });

  test("native Flow and native debug share endpoint scope; distinct endpoints stay isolated", async () => {
    const run = async (endpoint: string, email: string, debug = false) => {
      const data = input({ email });
      const context = new WorkflowContext({ ...data, alias: data.password }, {
        id: actor.userId,
        ...(debug ? { trigger_source: "debug", endpoint_name: endpoint } : { artifact_endpoint_id: endpoint }),
      });
      const params = { operation: "create_user", email: data.email, password: data.password,
        name: data.name, role: data.role, idempotency_key: data.idempotencyKey };
      context.nodesInputs.create = params;
      const result = await DypaiAuthNode.run({ input: params, context, sql,
        credentials: {}, step: { id: "create", node_type: "dypai_auth" } });
      expect(JSON.stringify(context.getExecutionSnapshot())).not.toContain(data.password);
      return result;
    };
    const first = await run("create-employee", "employee@example.test");
    const replay = await run("create-employee", "employee@example.test", true);
    expect(replay).toMatchObject({ id: first.id, replayed: true });
    const second = await run("create-creator", "creator@example.test", true);
    expect(second.id).not.toBe(first.id);
    expect(await sql`SELECT id FROM auth.account`).toHaveLength(2);
  });

  test("native Flow does not trust input identity or an unscoped debug label", async () => {
    const data = input();
    const params = { ...data, operation: "create_user", idempotency_key: data.idempotencyKey,
      current_user: { id: actor.userId, role: "admin" } };
    const context = new WorkflowContext({}, { id: "anonymous", artifact_endpoint_id: "create-employee" });
    const ctx = { input: params, context, sql, credentials: {}, step: { id: "create", node_type: "dypai_auth" } };
    await expect(DypaiAuthNode.run(ctx)).rejects.toMatchObject({ code: "AUTH_PROVISIONING_FORBIDDEN" });
    context.currentUser = { id: actor.userId, trigger_source: "debug", endpoint_name: "admin-debug" };
    await expect(DypaiAuthNode.run(ctx)).rejects.toMatchObject({ code: "AUTH_PROVISIONING_SCOPE_REQUIRED" });
    expect(await sql`SELECT id FROM auth.account`).toHaveLength(0);
  });

  test("credential insert failure rolls back user and receipt", async () => {
    await sql.unsafe(`ALTER TABLE auth.account ADD CONSTRAINT reject_test_credentials CHECK ("providerId" <> 'credential')`);
    try {
      await expect(create()).rejects.toMatchObject({ code: "AUTH_PROVISIONING_UNAVAILABLE", status: 503 });
      expect(await sql`SELECT id FROM auth."user" WHERE email = ${input().email}`).toHaveLength(0);
      expect(await sql`SELECT user_id FROM system.auth_provisioning_requests`).toHaveLength(0);
    } finally {
      await sql.unsafe(`ALTER TABLE auth.account DROP CONSTRAINT reject_test_credentials`);
    }
  });

  test("missing provisioning migration fails closed with 503 before writing", async () => {
    await sql.unsafe("DROP TABLE system.auth_provisioning_requests");
    try {
      await expect(create()).rejects.toMatchObject({ code: "AUTH_PROVISIONING_SCHEMA_REQUIRED", status: 503 });
      expect(await sql`SELECT id FROM auth."user" WHERE email = ${input().email}`).toHaveLength(0);
      expect(await sql`SELECT id FROM auth.account`).toHaveLength(0);
    } finally {
      await sql.unsafe(provisioningMigration);
    }
  });

  test("concurrent same-key calls and a lost-response retry produce one account and stable ID", async () => {
    const results = await Promise.all(Array.from({ length: 4 }, () => create()));
    expect(new Set(results.map(result => result.id)).size).toBe(1);
    expect(results.filter(result => result.created)).toHaveLength(1);
    const retry = await create();
    expect(retry).toMatchObject({ id: results[0]!.id, replayed: true, created: false });
    expect(await sql`SELECT id FROM auth.account`).toHaveLength(1);
    const receipts = await sql`SELECT * FROM system.auth_provisioning_requests`;
    expect(receipts).toHaveLength(1);
    expect(JSON.stringify(receipts)).not.toContain(input().password);
  });

  test("different keys racing on the same email produce one success and one conflict", async () => {
    const results = await Promise.allSettled([create(), create(input({ idempotencyKey: "another-operation-002" }))]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(failure.reason).toMatchObject({ code: "AUTH_PROVISIONING_EMAIL_EXISTS", status: 409 });
    expect(await sql`SELECT id FROM auth.account`).toHaveLength(1);
    expect(await sql`SELECT user_id FROM system.auth_provisioning_requests`).toHaveLength(1);
  });

  test("same key with changed password or role cannot reset or elevate the account", async () => {
    const created = await create();
    const [before] = await sql`SELECT password FROM auth.account WHERE "userId" = ${created.id}`;
    for (const override of [{ password: "Changed-password-43" }, { role: "editor" }]) {
      await expect(create(input(override))).rejects.toMatchObject({ code: "AUTH_PROVISIONING_IDEMPOTENCY_CONFLICT", status: 409 });
    }
    const [after] = await sql`SELECT u.role, a.password FROM auth."user" u JOIN auth.account a ON a."userId" = u.id WHERE u.id = ${created.id}`;
    expect(after).toMatchObject({ role: "viewer", password: before!.password });
  });

  test("replays recheck revoked management permission", async () => {
    await create();
    await sql`UPDATE system.roles SET permissions = '{}'::jsonb WHERE name = 'admin'`;
    await expect(create()).rejects.toMatchObject({ code: "AUTH_PROVISIONING_FORBIDDEN", status: 403 });
    expect(await sql`SELECT id FROM auth.account`).toHaveLength(1);
  });

  test("preexisting account is not adopted, altered, or deleted", async () => {
    const existing = await create(input({ idempotencyKey: undefined }), { kind: "service" });
    const before = await sql`SELECT row_to_json(u) AS snapshot FROM auth."user" u WHERE id = ${existing.id}`;
    await expect(create()).rejects.toMatchObject({ code: "AUTH_PROVISIONING_EMAIL_EXISTS", status: 409 });
    const after = await sql`SELECT row_to_json(u) AS snapshot FROM auth."user" u WHERE id = ${existing.id}`;
    expect(after).toEqual(before);
    expect(await sql`SELECT user_id FROM system.auth_provisioning_requests`).toHaveLength(0);
  });

  test("receipt remains after account deletion and prevents accidental recreation", async () => {
    const created = await create();
    await sql`DELETE FROM auth."user" WHERE id = ${created.id}`;
    expect(await sql`SELECT user_id FROM system.auth_provisioning_requests`).toHaveLength(1);
    await expect(create()).rejects.toMatchObject({ code: "AUTH_PROVISIONING_USER_UNAVAILABLE", status: 409 });
    expect(await sql`SELECT id FROM auth."user" WHERE email = ${input().email}`).toHaveLength(0);
  });

  test("invalid role, password, anonymous and viewer callers do not write", async () => {
    await expect(create(input({ role: "missing-role" }))).rejects.toMatchObject({ code: "AUTH_PROVISIONING_ROLE_NOT_FOUND" });
    await expect(create(input({ password: "short" }))).rejects.toMatchObject({ code: "AUTH_PROVISIONING_PASSWORD_POLICY" });
    await expect(create(input({ password: "" }))).rejects.toMatchObject({ code: "AUTH_PROVISIONING_INVALID_INPUT" });
    await expect(create(input(), { kind: "user", userId: "anonymous" })).rejects.toMatchObject({ code: "AUTH_PROVISIONING_FORBIDDEN" });
    await sql`UPDATE auth."user" SET role = 'viewer' WHERE id = ${actor.userId}`;
    await expect(create()).rejects.toMatchObject({ code: "AUTH_PROVISIONING_FORBIDDEN" });
    expect(await sql`SELECT id FROM auth."user" WHERE email = ${input().email}`).toHaveLength(0);
    expect(await sql`SELECT id FROM auth.account`).toHaveLength(0);
    expect(await sql`SELECT user_id FROM system.auth_provisioning_requests`).toHaveLength(0);
  });
});
