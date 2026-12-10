/**
 * El limitador de IA gestionada debe ser una ventana FIJA: «N llamadas por
 * minuto», no «N llamadas seguidas sin una pausa de un minuto».
 *
 * Ejecuta el script Lua real contra un redis-server local efímero. Si no hay
 * redis-server en la máquina, el test se salta (no hay forma honesta de
 * simular Lua sin Redis).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { RATE_LIMIT_LUA } from "../ai/managed";

const redisServer = Bun.which("redis-server");
const PORT = 46000 + Math.floor(Math.random() * 1000);

let proc: ReturnType<typeof Bun.spawn> | null = null;
let redis: Redis | null = null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hit(key: string, limit: number, ttlMs: number) {
  const raw = (await redis!.eval(RATE_LIMIT_LUA, 1, key, String(limit), String(ttlMs))) as [
    number,
    number,
    number,
  ];
  return { allowed: Number(raw[0]) === 1, count: Number(raw[1]), pttl: Number(raw[2]) };
}

describe.skipIf(!redisServer)("RATE_LIMIT_LUA (ventana fija)", () => {
  beforeAll(async () => {
    proc = Bun.spawn([redisServer!, "--port", String(PORT), "--save", "", "--appendonly", "no"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    redis = new Redis({ port: PORT, lazyConnect: true, maxRetriesPerRequest: 1 });
    redis.on("error", () => {});
    for (let i = 0; i < 50; i++) {
      try {
        await redis.connect();
        break;
      } catch {
        await sleep(50);
      }
    }
  });

  afterAll(async () => {
    redis?.disconnect();
    proc?.kill();
  });

  test("corta al pasar el límite dentro de la misma ventana", async () => {
    const key = "t:dentro";
    expect((await hit(key, 3, 5_000)).allowed).toBe(true);
    expect((await hit(key, 3, 5_000)).allowed).toBe(true);
    expect((await hit(key, 3, 5_000)).allowed).toBe(true);
    const cuarta = await hit(key, 3, 5_000);
    expect(cuarta.allowed).toBe(false);
    expect(cuarta.pttl).toBeGreaterThan(0);
  });

  test("un ritmo constante por debajo del límite no se corta nunca", async () => {
    // Límite 3 por ventana de 600 ms, llamando cada 250 ms (~2,4 por ventana).
    // Con la caducidad renovada en cada llamada, la clave no caducaba nunca y
    // la 4.ª llamada se rechazaba aunque el ritmo estuviera bajo el límite.
    const key = "t:ritmo";
    for (let i = 0; i < 8; i++) {
      const r = await hit(key, 3, 600);
      expect(r.allowed).toBe(true);
      await sleep(250);
    }
  });

  test("la caducidad no se renueva con cada llamada", async () => {
    const key = "t:ttl";
    const primera = await hit(key, 10, 1_000);
    await sleep(300);
    const segunda = await hit(key, 10, 1_000);
    expect(segunda.pttl).toBeLessThan(primera.pttl - 200);
  });

  test("repara una clave que se quedó sin caducidad", async () => {
    const key = "t:sin-ttl";
    await redis!.set(key, "5");
    const r = await hit(key, 3, 2_000);
    expect(r.allowed).toBe(false);
    expect(await redis!.pttl(key)).toBeGreaterThan(0);

    await redis!.set(key, "1");
    await hit(key, 3, 2_000);
    expect(await redis!.pttl(key)).toBeGreaterThan(0);
  });
});
