import Redis, { type RedisOptions } from "ioredis";
import { resolveSafeTcpTarget, type ResolvedTarget } from "../../../core/net-guard";

/**
 * ioredis is already a dependency of the engine, so the Redis node adds no new
 * package — in line with the "no external SDKs" rule in dypai-node-standard.txt.
 *
 * Retries are disabled: a workflow step should fail fast and let the graph's
 * error handling decide, rather than hang while ioredis reconnects forever.
 */
/**
 * Client options for a tenant's Redis credential. `target` is the address the
 * egress guard vetted for `config.host` (null when the guard is not enforcing).
 */
export function redisConnectionOptions(config: any, target: ResolvedTarget | null): RedisOptions {
  const { host, port, password, username, database, tls } = config;
  const useTls = tls === true || tls === "true";

  return {
    // Connect to the address that was checked, so the name cannot be re-pointed
    // between the check and the connection.
    host: target?.address ?? host,
    port: Number(port) || 6379,
    ...(password ? { password } : {}),
    ...(username ? { username } : {}),
    db: Number(database) || 0,
    // Connecting by address: keep the certificate / SNI check on the hostname.
    ...(useTls ? { tls: target ? { servername: target.hostname } : {} } : {}),
    connectTimeout: 10_000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    lazyConnect: false,
    enableOfflineQueue: false,
  };
}

export const createRedisConnection = async (config: any) => {
  // The host comes from a tenant credential. Internal targets are refused: the
  // platform's own Redis lives on this network.
  const target = await resolveSafeTcpTarget(config.host, "redis");
  return new Redis(redisConnectionOptions(config, target));
};
