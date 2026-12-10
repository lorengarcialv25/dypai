import { redisClient } from "../core/redis";
import { logger } from "../core/logger";
import { isPoolMode } from "../core/project-config";
import type { ProjectConfig } from "../core/project-config";

const REDIS_PREFIX = "conc:";
const SLOT_TTL_SECONDS = 60; // Auto-expire slots after 1 min (safety net for crashes)

// Local counter fallback (when Redis is unavailable)
const localCounters = new Map<string, number>();

// Lua script: atomic acquire — INCR only if under limit, else return -1
const ACQUIRE_LUA = `
local key = KEYS[1]
local max = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local current = redis.call('GET', key)
current = current and tonumber(current) or 0
if current >= max then
  return -1
end
local newVal = redis.call('INCR', key)
if newVal > max then
  redis.call('DECR', key)
  return -1
end
redis.call('EXPIRE', key, ttl)
return newVal
`;

// Lua script: atomic release — DECR but clamp to 0
const RELEASE_LUA = `
local key = KEYS[1]
local ttl = tonumber(ARGV[1])
local val = redis.call('DECR', key)
if val < 0 then
  redis.call('SET', key, '0')
  val = 0
end
if val > 0 then
  redis.call('EXPIRE', key, ttl)
end
return val
`;

/**
 * Acquire a concurrency slot for a project.
 * Returns true if a slot was acquired, false if at capacity.
 *
 * Uses an atomic Lua script in Redis to prevent race conditions.
 * Falls back to local counters if Redis is unavailable.
 */
export async function acquireConcurrencySlot(projectId: string, config: ProjectConfig): Promise<boolean> {
  if (!isPoolMode()) return true;

  const maxConcurrency = config.max_concurrency;
  if (maxConcurrency <= 0) return true; // unlimited

  const redis = redisClient.getClient();
  const key = REDIS_PREFIX + projectId;

  if (redis) {
    try {
      const result = await redis.eval(
        ACQUIRE_LUA, 1, key,
        String(maxConcurrency), String(SLOT_TTL_SECONDS)
      );
      const val = Number(result);
      if (val === -1) {
        logger.debug(`[Concurrency] Project ${projectId} at capacity (${maxConcurrency})`);
        return false;
      }
      localCounters.set(projectId, val);
      return true;
    } catch (error) {
      logger.warn("[Concurrency] Redis error, using local counter", error);
    }
  }

  // Fallback: local counter (works within single pod)
  const current = localCounters.get(projectId) || 0;
  if (current >= maxConcurrency) return false;
  localCounters.set(projectId, current + 1);
  return true;
}

/**
 * Release a concurrency slot for a project.
 * Must be called in a finally block after workflow execution.
 */
export async function releaseConcurrencySlot(projectId: string): Promise<void> {
  if (!isPoolMode()) return;

  const redis = redisClient.getClient();
  const key = REDIS_PREFIX + projectId;

  if (redis) {
    try {
      const result = await redis.eval(RELEASE_LUA, 1, key, String(SLOT_TTL_SECONDS));
      localCounters.set(projectId, Math.max(0, Number(result)));
      return;
    } catch (error) {
      logger.warn("[Concurrency] Redis error on release", error);
    }
  }

  // Fallback: local counter
  const current = localCounters.get(projectId) || 0;
  localCounters.set(projectId, Math.max(0, current - 1));
}

/**
 * Get current concurrency stats for monitoring.
 */
export function getConcurrencyStats() {
  return {
    projects: localCounters.size,
    slots: Object.fromEntries(localCounters),
  };
}
