import { Context, Next } from "hono";
import { redisClient } from "../core/redis";
import { logger } from "../core/logger";
import { getProject } from "./project";
import { isPoolMode } from "../core/project-config";

// Lua script: atomic INCR with TTL — returns current count after increment
// Sets TTL only on first creation (when count becomes 1)
const RATE_LIMIT_LUA = `
local key = KEYS[1]
local count = redis.call('INCR', key)
if count == 1 then
  redis.call('PEXPIRE', key, ARGV[1])
end
return count
`;

/**
 * Rate limiter middleware using Redis fixed-window counter.
 * Limits requests per second per project based on plan_config.rate_limit_rps.
 *
 * Uses a single atomic Lua script (1 Redis round trip) instead of ZADD sliding window.
 * Only active in pool mode — dedicated mode relies on external rate limiting (nginx).
 */
export async function rateLimiterMiddleware(c: Context, next: Next) {
  if (!isPoolMode()) return next();

  // Skip rate limiting for admin and auth routes (they have their own auth checks)
  const path = c.req.path;
  if (path.startsWith("/api/v0/admin") || path.startsWith("/api/v0/auth")) {
    return next();
  }

  const { projectId, config } = getProject(c);
  const maxRps = config.rate_limit_rps;

  if (maxRps <= 0) return next(); // unlimited

  const redis = redisClient.getClient();
  if (!redis) return next(); // No Redis = no rate limiting, fail open

  // Fixed window: key changes every second
  const windowKey = `rl:${projectId}:${Math.floor(Date.now() / 1000)}`;

  try {
    const count = Number(await redis.eval(RATE_LIMIT_LUA, 1, windowKey, "1000"));

    if (count > maxRps) {
      c.header("Retry-After", "1");
      c.header("X-RateLimit-Limit", String(maxRps));
      c.header("X-RateLimit-Remaining", "0");
      logger.debug(`[RateLimit] Project ${projectId} exceeded ${maxRps} rps (current: ${count})`);
      return c.json({ error: "Rate limit exceeded", limit: maxRps, retry_after: 1 }, 429);
    }

    c.header("X-RateLimit-Limit", String(maxRps));
    c.header("X-RateLimit-Remaining", String(Math.max(0, maxRps - count)));
  } catch (error) {
    // Redis error = allow through (fail open)
    logger.warn("[RateLimit] Redis error, allowing request", error);
  }

  return next();
}
