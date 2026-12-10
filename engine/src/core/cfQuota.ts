import { redisClient } from "./redis";
import { logger } from "./logger";

/**
 * cfQuota — contador atómico mensual de invocaciones de CF Functions (un nodo
 * javascript_code que corre en el edge porque usa npm). Mismo patrón que
 * emailQuota: check-and-increment atómico en Redis, scope = ORGANIZACIÓN (los
 * planes son a nivel de org → todos los proyectos de la org comparten el cupo).
 *
 * Key:  cf_usage:{scopeId}:{YYYY-MM}  (mes natural, TTL ~35 días)
 * Límite: ProjectConfig.cf_max_invocations_per_month (del plan).
 *
 * - limit <= 0 → ilimitado (dedicated / pre-migración / plan sin tope).
 * - Fail-open: si Redis falla, se permite (nunca bloquea por una caída de Redis).
 * - Incremento pre-emptivo (antes de invocar) para que ráfagas concurrentes no
 *   se cuelen; si la invocación falla, el caller llama release() (best-effort).
 */

const TTL_MS = 35 * 24 * 60 * 60 * 1000; // ~35 días — sobrevive a cualquier mes natural

const CF_QUOTA_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', key) or '0')
if current >= limit then
  return {0, current, redis.call('PTTL', key)}
end
current = redis.call('INCR', key)
if current == 1 then
  redis.call('PEXPIRE', key, ttl)
end
return {1, current, redis.call('PTTL', key)}
`;

export interface CfQuotaResult {
  allowed: boolean;
  current: number;
  limit: number;
}

function currentPeriod(): string {
  return new Date().toISOString().slice(0, 7); // "YYYY-MM"
}

export class CfQuotaManager {
  private static instance: CfQuotaManager;
  private constructor() {}
  public static getInstance(): CfQuotaManager {
    if (!CfQuotaManager.instance) CfQuotaManager.instance = new CfQuotaManager();
    return CfQuotaManager.instance;
  }

  /** Reserva atómicamente una invocación para la org este mes. allowed=false solo si limit>0 y ya alcanzado. */
  public async checkAndIncrement(scopeId: string, limit: number): Promise<CfQuotaResult> {
    if (!limit || limit <= 0) return { allowed: true, current: -1, limit: 0 };
    const redis = redisClient.getClient();
    if (!redis) return { allowed: true, current: -1, limit }; // fail-open
    const key = `cf_usage:${scopeId}:${currentPeriod()}`;
    try {
      const raw = (await redis.eval(CF_QUOTA_LUA, 1, key, String(limit), String(TTL_MS))) as [
        number,
        number,
        number,
      ];
      return { allowed: Number(raw[0]) === 1, current: Number(raw[1]) || 0, limit };
    } catch (error) {
      logger.error("CfQuotaManager: Redis check failed", error);
      return { allowed: true, current: -1, limit }; // fail-open
    }
  }

  /** Devuelve una invocación reservada (compensación si la invocación falla tras reservar). Best-effort. */
  public async release(scopeId: string): Promise<void> {
    const redis = redisClient.getClient();
    if (!redis) return;
    try {
      await redis.eval(
        "local c = tonumber(redis.call('GET', KEYS[1]) or '0'); if c > 0 then return redis.call('DECR', KEYS[1]) end; return c",
        1,
        `cf_usage:${scopeId}:${currentPeriod()}`,
      );
    } catch {
      /* best-effort */
    }
  }
}
