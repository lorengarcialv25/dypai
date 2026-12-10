import type { RedisOptions } from "ioredis";
import { getSettings } from "./config";

/**
 * Construye opciones de conexión a Redis, preferentemente via Sentinel.
 *
 * Redis en K8s es HA (1 master + N replicas). Si el cliente conecta directo
 * al Service `redis-ha:6379`, el round-robin puede aterrizar en una replica
 * que rechaza writes con `READONLY`. Con Sentinel, ioredis consulta a los
 * sentinels para descubrir el master actual y se mueve al nuevo master en
 * cada failover automáticamente.
 *
 * Modo de funcionamiento:
 * - Si `REDIS_SENTINELS` está seteado → configura ioredis con {sentinels, name}
 * - Si no → parsea REDIS_URL directo (dev/local, comportamiento previo)
 *
 * `overrides` permite a cada caller fijar opciones específicas (ej. BullMQ
 * requiere `maxRetriesPerRequest: null`, el cliente general usa `3`).
 */
export function buildRedisConnection(overrides: Partial<RedisOptions> = {}): RedisOptions {
  const settings = getSettings();

  const baseReconnect: Pick<RedisOptions, "retryStrategy" | "reconnectOnError"> = {
    retryStrategy: (times: number) => Math.min(times * 200, 5000),
    reconnectOnError: (err: Error) => {
      // READONLY = landed on a replica (failover o round-robin). ioredis
      // volverá a preguntar a sentinels por el master vigente al reconectar.
      const targetErrors = ["READONLY", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"];
      return targetErrors.some((e) => err.message.includes(e));
    },
  };

  const sentinelsEnv = settings.REDIS_SENTINELS?.trim();

  if (sentinelsEnv) {
    const sentinels = sentinelsEnv
      .split(",")
      .map((hp: string) => hp.trim())
      .filter(Boolean)
      .map((hp: string) => {
        const [host, port] = hp.split(":");
        return { host, port: parseInt(port || "26379", 10) };
      });

    return {
      sentinels,
      name: settings.REDIS_MASTER_NAME || "mymaster",
      password: settings.REDIS_PASSWORD || undefined,
      ...baseReconnect,
      ...overrides,
    };
  }

  if (!settings.REDIS_URL) {
    throw new Error("REDIS_URL or REDIS_SENTINELS is required");
  }

  const url = new URL(settings.REDIS_URL);
  return {
    host: url.hostname,
    port: parseInt(url.port, 10) || 6379,
    password: url.password || undefined,
    username: url.username || undefined,
    ...(url.protocol === "rediss:" && { tls: {} }),
    ...baseReconnect,
    ...overrides,
  };
}
