/**
 * Un «pod» de verdad: proceso independiente que carga el gate contra un Redis
 * REAL. Lo lanza `pool-gate-two-pods.test.ts` dos veces con papeles distintos
 * para reproducir el despertar perdido entre pods (DYP-345) sin mocks.
 *
 *   holder  → toma la única plaza, espera a que el otro esté en cola, y la
 *             suelta EN ESTE PROCESO (su drainQueue solo ve su propia cola).
 *   waiter  → pide plaza, se encola en SU proceso, y mide cuánto tarda en
 *             despertar cuando la plaza se libera en el otro.
 *
 * Coordinación por claves en Redis con TTL corto; salida: una línea JSON.
 */
import { acquireGate, releaseGate } from "../pool-gate";
import { redisClient } from "../../core/redis";

const role = process.argv[2];
const projectId = process.argv[3];
const config = { max_concurrency: 1, plan_priority: 1, workflow_timeout_seconds: 5 } as any;

const redis = redisClient.getClient();
if (!redis) {
  console.log(JSON.stringify({ role, error: "sin Redis: falta REDIS_URL" }));
  process.exit(2);
}

const out = (payload: Record<string, unknown>) => console.log(JSON.stringify({ role, ...payload }));
const waitForKey = async (key: string, ms = 8000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await redis.exists(key)) return true;
    await Bun.sleep(20);
  }
  return false;
};

try {
  if (role === "holder") {
    const acquired = await acquireGate(projectId, config);
    await redis.set(`${projectId}:holding`, "1", "EX", 30);
    if (!(await waitForKey(`${projectId}:queued`))) {
      out({ error: "el waiter nunca se encoló" });
      process.exit(3);
    }
    await Bun.sleep(150);
    await releaseGate(projectId);
    out({ acquired, released_at: Date.now() });
    await Bun.sleep(100); // deja salir el DECR antes de morir
    process.exit(0);
  }

  if (role === "waiter") {
    if (!(await waitForKey(`${projectId}:holding`))) {
      out({ error: "el holder nunca tomó la plaza" });
      process.exit(3);
    }
    const t0 = Date.now();
    const pending = acquireGate(projectId, config);
    await Bun.sleep(100); // el acquire directo ya falló: estamos en la cola de ESTE proceso
    await redis.set(`${projectId}:queued`, "1", "EX", 30);
    try {
      await pending;
      out({ acquired_ms: Date.now() - t0 });
      await releaseGate(projectId);
      process.exit(0);
    } catch (error) {
      out({ error: String((error as Error).message), waited_ms: Date.now() - t0 });
      process.exit(4);
    }
  }

  out({ error: `papel desconocido: ${role}` });
  process.exit(2);
} catch (error) {
  out({ error: String((error as Error).message) });
  process.exit(5);
}
