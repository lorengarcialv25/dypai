/**
 * `credential_id` resolution against REAL Postgres.
 *
 * The bug this pins: flows routinely carry the credential NAME instead of its
 * UUID (`credential_id: "stripe"`). That reached `WHERE id = 'stripe'` against a
 * uuid column and Postgres aborted the step with `invalid input syntax for type
 * uuid` — an opaque 500. A mocked `sql` would never have caught it, because the
 * failure IS the Postgres type check; hence a real database here.
 *
 * Skip unless TEST_DATABASE_URL or Docker is available.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { requestSqlStorage } from "../../core/db";
import { resolveCredentials } from "../stepExecutor";
import type { DypaiNodeDefinition } from "../nodes/types";

const IMAGE = "postgres:16";
const CONTAINER_PREFIX = "dypai-test-pg-cred-";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const SKIP = !process.env.TEST_DATABASE_URL && !dockerAvailable();

// Generous by default: a full-suite run starts several Postgres containers at
// once, and under that contention a 30s budget is not enough to come up.
async function waitForPostgres(dsn: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    const probe = postgres(dsn, { max: 1, connect_timeout: 2 });
    try {
      await probe`SELECT 1`;
      await probe.end({ timeout: 1 });
      return;
    } catch (e) {
      lastErr = e;
      await probe.end({ timeout: 1 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Postgres not ready after ${timeoutMs}ms: ${lastErr}`);
}

// Minimal node definition: the `type` doubles as the credential type when the
// node declares no explicit `credentials` block.
const STRIPE_NODE = { type: "stripe", parameters: [] } as unknown as DypaiNodeDefinition;

describe.skipIf(SKIP)("resolveCredentials (real Postgres)", () => {
  let containerName: string | null = null;
  let dsn = "";
  let db: ReturnType<typeof postgres>;
  let stripeId = "";

  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      dsn = process.env.TEST_DATABASE_URL;
    } else {
      containerName = `${CONTAINER_PREFIX}${process.pid}`;
      execFileSync("docker", [
        "run", "-d", "--rm", "--name", containerName,
        "-e", "POSTGRES_PASSWORD=test",
        "-e", "POSTGRES_DB=dypai_test",
        "-P", IMAGE,
      ], { stdio: "ignore" });
      const port = execFileSync("docker", ["port", containerName, "5432/tcp"])
        .toString().trim().split(":").pop();
      dsn = `postgres://postgres:test@127.0.0.1:${port}/dypai_test`;
    }
    await waitForPostgres(dsn);

    db = postgres(dsn, { max: 2 });
    await db`CREATE SCHEMA IF NOT EXISTS system`;
    await db`
      CREATE TABLE IF NOT EXISTS system.credentials (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        type text NOT NULL,
        data_encrypted text NOT NULL,
        created_at timestamptz DEFAULT now()
      )
    `;
    // Stored plaintext: decryptData passes non-Fernet values through untouched,
    // so no encryption key is needed to exercise the lookup.
    const [row] = await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES ('stripe', 'stripe', 'sk_test_123')
      RETURNING id
    `;
    stripeId = String(row.id);
  }, 120_000);

  afterAll(async () => {
    await db?.end({ timeout: 5 }).catch(() => {});
    if (containerName) {
      try { execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" }); } catch { /* already gone */ }
    }
  });

  const resolve = (credential_id: string) =>
    requestSqlStorage.run(db, () => resolveCredentials(STRIPE_NODE, { credential_id }));

  test("resolves a credential referenced by its UUID", async () => {
    await expect(resolve(stripeId)).resolves.toEqual({ apiKey: "sk_test_123" });
  });

  test("resolves a credential referenced by its NAME", async () => {
    await expect(resolve("stripe")).resolves.toEqual({ apiKey: "sk_test_123" });
  });

  test("an unknown name fails with an actionable error, not a Postgres type error", async () => {
    let caught: any;
    try {
      await resolve("does-not-exist");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(String(caught.message)).toContain("Credential not found: does-not-exist");
    // The regression itself: this must never surface as `invalid input syntax
    // for type uuid`, which told the user nothing and read as a platform crash.
    expect(String(caught.message)).not.toContain("invalid input syntax");
  });

  test("a duplicated name is reported as ambiguous instead of silently picking one", async () => {
    await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES ('dupe', 'stripe', 'sk_a'), ('dupe', 'stripe', 'sk_b')
    `;
    try {
      await expect(resolve("dupe")).rejects.toThrow(/ambiguous/i);
    } finally {
      await db`DELETE FROM system.credentials WHERE name = 'dupe'`;
    }
  });

  test("a type mismatch is still reported as a mismatch", async () => {
    await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES ('mailer', 'sendgrid', 'sg_key')
    `;
    try {
      await expect(resolve("mailer")).rejects.toThrow(/type mismatch/i);
    } finally {
      await db`DELETE FROM system.credentials WHERE name = 'mailer'`;
    }
  });
});
