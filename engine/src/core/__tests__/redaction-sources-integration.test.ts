/** Real PostgreSQL + Fernet: complete, missing, denied, corrupt and timed-out loads. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { requestConfigStorage, requestSqlStorage } from "../db";
import { encryptData } from "../encryption";
import { loadRedactionSources } from "../redaction-sources";
import { redactSecrets } from "../redact-secrets";

const IMAGE = "postgres:16";
const CONTAINER_PREFIX = "dypai-test-pg-redaction-";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const SKIP = !process.env.TEST_DATABASE_URL && !dockerAvailable();

// Clave Fernet de juguete, generada aquí. No sale de ningún entorno real.
const TEST_KEY = Buffer.alloc(32, 7).toString("base64url");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64url");

const STRIPE_KEY = "sk_live_51NxxxxxxxxxxxxxxxxTEST";
const OAUTH_TOKEN = "ya29.a0AfH6SMBxxxxxxxxxxxxxxTEST";
const REFRESH = "1//04xxxxxxxxxxxxxxxxxxxxTEST";
const LEGACY_PLAIN = "legacy-plaintext-secret-value";

async function waitForPostgres(dsn: string, timeoutMs = 30_000): Promise<void> {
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

describe.skipIf(SKIP)("loadRedactionSources (real Postgres)", () => {
  let containerName: string | null = null;
  let db: ReturnType<typeof postgres>;

  /** La función bajo prueba, con `sql` y la clave enrutados a este contenedor. */
  const load = (key: string = TEST_KEY, timeoutMs?: number) =>
    requestSqlStorage.run(db, () =>
      requestConfigStorage.run({ encryption_key: key } as any, () => loadRedactionSources(timeoutMs)),
    );

  /** Cifra con la clave indicada, igual que lo haría el plano de control. */
  const cipher = (data: unknown, key: string = TEST_KEY): string =>
    requestConfigStorage.run({ encryption_key: key } as any, () => encryptData(data))!;

  beforeAll(async () => {
    let dsn: string;
    if (process.env.TEST_DATABASE_URL) {
      dsn = process.env.TEST_DATABASE_URL;
    } else {
      containerName = `${CONTAINER_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
      execFileSync("docker", [
        "run", "-d", "--rm", "--name", containerName,
        "-e", "POSTGRES_PASSWORD=postgres",
        "-p", "127.0.0.1::5432",
        IMAGE,
      ]);
      const portOutput = execFileSync("docker", ["port", containerName, "5432/tcp"], { encoding: "utf-8" });
      const lines = portOutput.trim().split("\n").filter(Boolean);
      const hostPort = lines[lines.length - 1]!.split(":").pop();
      dsn = `postgresql://postgres:postgres@127.0.0.1:${hostPort}/postgres`;
      await waitForPostgres(dsn);
    }
    db = postgres(dsn, { max: 5 });
  }, 90_000);

  afterAll(async () => {
    await db?.end({ timeout: 2 }).catch(() => {});
    if (containerName) {
      try {
        execFileSync("docker", ["stop", containerName]);
      } catch {
        /* best effort */
      }
    }
  });

  /** Esquema textual del plano de control (initializer.py:612-619). */
  async function resetCredentials(): Promise<void> {
    await db`CREATE SCHEMA IF NOT EXISTS system`;
    await db`DROP TABLE IF EXISTS system.credentials`;
    await db`
      CREATE TABLE system.credentials (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        data_encrypted TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        created_by TEXT
      )
    `;
  }

  test("la consulta corre contra el esquema real y devuelve el secret por su nombre", async () => {
    await resetCredentials();
    await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES ('STRIPE_KEY', 'custom', ${cipher({ value: STRIPE_KEY })})
    `;

    const sources = await load();
    expect(sources).toEqual({ complete: true, sources: [{ name: "STRIPE_KEY", value: STRIPE_KEY }] });
  });

  test("una credencial OAuth se aplana a sus tokens", async () => {
    await resetCredentials();
    await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES ('google', 'oauth2', ${cipher({
        access_token: OAUTH_TOKEN,
        refresh_token: REFRESH,
        expires_in: 3599,
      })})
    `;

    const loaded = await load();
    expect(loaded.complete).toBe(true);
    if (!loaded.complete) throw new Error("Expected complete sources");
    const values = loaded.sources.map((s) => s.value);
    expect(values).toContain(OAUTH_TOKEN);
    expect(values).toContain(REFRESH);
    expect(values).not.toContain(3599);
  });

  test("un descifrado fallido invalida todo el conjunto", async () => {
    await resetCredentials();
    await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES
        ('STRIPE_KEY', 'custom', ${cipher({ value: STRIPE_KEY })}),
        ('rotada', 'oauth2', ${cipher({ access_token: "no-descifrable-con-la-otra" }, OTHER_KEY)})
    `;

    const sources = await load();
    expect(sources).toEqual({ complete: false, reason: "decrypt_failed" });
  });

  test("un valor legacy en claro (no Fernet) también se cubre", async () => {
    await resetCredentials();
    await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES ('LEGACY', 'custom', ${LEGACY_PLAIN})
    `;

    expect(await load()).toEqual({ complete: true, sources: [{ name: "LEGACY", value: LEGACY_PLAIN }] });
  });

  test("una tabla vacía devuelve una lista vacía, no un error", async () => {
    await resetCredentials();
    expect(await load()).toEqual({ complete: true, sources: [] });
  });

  test("sin tabla declara carga incompleta", async () => {
    await db`DROP TABLE IF EXISTS system.credentials`;
    expect(await load()).toEqual({ complete: false, reason: "query_failed" });
  });

  test("permiso denegado no se confunde con una tabla vacía", async () => {
    await resetCredentials();
    await db`CREATE ROLE dyp494_reader`;
    const connection = await db.reserve();
    try {
      await connection`SET ROLE dyp494_reader`;
      const result = await requestSqlStorage.run(connection as any, () => loadRedactionSources());
      expect(result).toEqual({ complete: false, reason: "query_failed" });
    } finally {
      await connection`RESET ROLE`;
      connection.release();
      await db`DROP ROLE dyp494_reader`;
    }
  });

  test("una tabla bloqueada vence el presupuesto y no deja trabajo acumulado", async () => {
    await resetCredentials();
    await db.begin(async tx => {
      await tx`LOCK TABLE system.credentials IN ACCESS EXCLUSIVE MODE`;
      const start = performance.now();
      expect(await load(TEST_KEY, 100)).toEqual({ complete: false, reason: "timeout" });
      expect(performance.now() - start).toBeLessThan(1_000);
    });
    expect(await load()).toEqual({ complete: true, sources: [] });
  });

  test("lo que se archivaría con estas fuentes no lleva el secreto dentro", async () => {
    await resetCredentials();
    await db`
      INSERT INTO system.credentials (name, type, data_encrypted)
      VALUES
        ('STRIPE_KEY', 'custom', ${cipher({ value: STRIPE_KEY })}),
        ('google', 'oauth2', ${cipher({ access_token: OAUTH_TOKEN })})
    `;

    const sources = await load();
    // Claves de nombre INOCENTE a propósito: bajo `api_key` o `authorization`
    // saltaría la redacción por clave y no probaría nada nuevo. El caso que
    // encontró el cliente es justo este — el secreto viajando bajo un nombre
    // que no levanta sospechas, que solo la redacción POR VALOR tapa.
    const archived = redactSecrets(
      {
        ok: true,
        upstream: { note: `Bearer ${OAUTH_TOKEN}`, merchant_reference: STRIPE_KEY },
        attempts: 1,
      },
      sources.complete ? sources.sources : (() => { throw new Error("Incomplete load"); })(),
    );

    const serialized = JSON.stringify(archived);
    expect(serialized).not.toContain(STRIPE_KEY);
    expect(serialized).not.toContain(OAUTH_TOKEN);
    expect((archived as any).attempts).toBe(1);
    expect((archived as any).upstream.merchant_reference).toBe("[secret:STRIPE_KEY]");
    // El token OAuth se sustituye dentro de la cadena, no se borra la cadena.
    expect((archived as any).upstream.note).toContain("Bearer ");
    expect((archived as any).upstream.note).not.toContain(OAUTH_TOKEN);
  });
});
