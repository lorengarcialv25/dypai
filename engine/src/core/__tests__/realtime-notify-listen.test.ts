/**
 * La cadena de realtime, de punta a punta, contra Postgres REAL:
 *
 *   trigger en la tabla → pg_notify('dypai_realtime') → LISTEN → callback
 *
 * Por qué existe este fichero: los otros 5 tests de realtime cubren políticas,
 * aislamiento, canales y presencia — toda la lógica ALREDEDOR de la fontanería.
 * Nadie probaba la fontanería. Por eso `require("postgres")` (que bajo Bun
 * devuelve el namespace del módulo, no la función) pudo dejar el listener por
 * proyecto sin arrancar desde abr-2026 sin que ningún test se enterara: el
 * fallo se tragaba con `.catch(() => {})` y se logueaba como WARN.
 *
 * Un test que solo comprobara "el módulo importa" no habría servido: hay que
 * abrir la conexión, emitir el NOTIFY y esperar a que llegue.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { getRealtimeTriggerSQL } from "../realtime";

const IMAGE = "postgres:16";
const CONTAINER_PREFIX = "dypai-test-pg-rt-";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const SKIP = !process.env.TEST_DATABASE_URL && !dockerAvailable();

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

describe.skipIf(SKIP)("realtime NOTIFY → LISTEN (real Postgres)", () => {
  let containerName: string | null = null;
  let dsn = "";
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      dsn = process.env.TEST_DATABASE_URL;
    } else {
      containerName = `${CONTAINER_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
      execFileSync("docker", [
        "run", "-d", "--rm", "--name", containerName,
        "-e", "POSTGRES_PASSWORD=postgres", "-P", IMAGE,
      ]);
      const portOutput = execFileSync("docker", ["port", containerName, "5432/tcp"], {
        encoding: "utf-8",
      });
      const lines = portOutput.trim().split("\n").filter(Boolean);
      const hostPort = lines[lines.length - 1]!.split(":").pop();
      dsn = `postgresql://postgres:postgres@127.0.0.1:${hostPort}/postgres`;
      await waitForPostgres(dsn);
    }

    sql = postgres(dsn, { max: 5 });
    await sql`CREATE TABLE IF NOT EXISTS public.rt_demo (id SERIAL PRIMARY KEY, nombre TEXT)`;
    await sql.unsafe(getRealtimeTriggerSQL("public", "rt_demo"));
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 }).catch(() => {});
    if (containerName) {
      try {
        execFileSync("docker", ["stop", containerName]);
      } catch {
        /* best effort */
      }
    }
  });

  /** Abre un LISTEN dedicado igual que hace startProjectListener. */
  async function withListener(
    fn: (received: Promise<any>) => Promise<void>,
  ): Promise<void> {
    const listenSql = postgres(dsn, { max: 1, idle_timeout: 0, connect_timeout: 10 });
    try {
      let resolve!: (v: any) => void;
      const received = new Promise<any>((r) => { resolve = r; });
      await listenSql.listen("dypai_realtime", (payload: string) => {
        resolve(JSON.parse(payload));
      });
      await fn(received);
    } finally {
      await listenSql.end({ timeout: 2 }).catch(() => {});
    }
  }

  function timeout(ms: number): Promise<never> {
    return new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`sin NOTIFY tras ${ms}ms`)), ms),
    );
  }

  test("un INSERT llega al listener con la fila", async () => {
    await withListener(async (received) => {
      await sql`INSERT INTO public.rt_demo (nombre) VALUES ('alta')`;
      const evt = await Promise.race([received, timeout(5000)]);
      expect(evt.event).toBe("INSERT");
      expect(evt.table).toBe("rt_demo");
      expect(evt.record.nombre).toBe("alta");
      expect(evt.old_record).toBeNull();
    });
  }, 20_000);

  test("un UPDATE llega con fila nueva y anterior", async () => {
    const [row] = await sql<{ id: number }[]>`
      INSERT INTO public.rt_demo (nombre) VALUES ('antes') RETURNING id
    `;
    await withListener(async (received) => {
      await sql`UPDATE public.rt_demo SET nombre = 'despues' WHERE id = ${row!.id}`;
      const evt = await Promise.race([received, timeout(5000)]);
      expect(evt.event).toBe("UPDATE");
      expect(evt.record.nombre).toBe("despues");
      expect(evt.old_record.nombre).toBe("antes");
    });
  }, 20_000);

  test("un DELETE llega con la fila anterior", async () => {
    const [row] = await sql<{ id: number }[]>`
      INSERT INTO public.rt_demo (nombre) VALUES ('a borrar') RETURNING id
    `;
    await withListener(async (received) => {
      await sql`DELETE FROM public.rt_demo WHERE id = ${row!.id}`;
      const evt = await Promise.race([received, timeout(5000)]);
      expect(evt.event).toBe("DELETE");
      expect(evt.record).toBeNull();
      expect(evt.old_record.nombre).toBe("a borrar");
    });
  }, 20_000);

  test("una fila enorme se degrada a metadatos, no revienta el límite de pg_notify", async () => {
    // pg_notify corta duro en 8000 bytes: el trigger debe mandar solo metadatos.
    await withListener(async (received) => {
      await sql`INSERT INTO public.rt_demo (nombre) VALUES (${"x".repeat(9000)})`;
      const evt = await Promise.race([received, timeout(5000)]);
      expect(evt.truncated).toBe(true);
      expect(evt.table).toBe("rt_demo");
      expect(evt.record).toBeUndefined();
    });
  }, 20_000);
});
