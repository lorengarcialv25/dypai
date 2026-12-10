import { redisClient } from "./redis";
import { logger } from "./logger";

const CACHE_TTL_MS = 10_000; // 10 seconds in-memory cache

interface CacheEntry {
  exceeded: boolean;
  ts: number;
}

/**
 * StorageQuotaManager — checks whether a project's DB storage quota
 * has been exceeded.  The Python API scanner publishes quota state to
 * Redis every ~120s; this manager reads those keys with a 10s in-memory
 * cache to avoid hitting Redis on every workflow execution.
 *
 * Fail-open: if Redis is unavailable or the key doesn't exist → false
 * (never block writes due to infrastructure issues).
 */
export class StorageQuotaManager {
  private static instance: StorageQuotaManager;
  private cache = new Map<string, CacheEntry>();

  private constructor() {}

  public static getInstance(): StorageQuotaManager {
    if (!StorageQuotaManager.instance) {
      StorageQuotaManager.instance = new StorageQuotaManager();
    }
    return StorageQuotaManager.instance;
  }

  /**
   * Returns true if the project has exceeded its DB storage quota.
   * Fail-open: returns false on any error.
   */
  public async isDbQuotaExceeded(projectId: string): Promise<boolean> {
    // 1. Check in-memory cache
    const cached = this.cache.get(projectId);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return cached.exceeded;
    }

    // 2. Check Redis
    const redis = redisClient.getClient();
    if (!redis) {
      return false; // fail-open
    }

    try {
      const val = await redis.get(`db_quota:${projectId}:exceeded`);
      const exceeded = val === "1";

      this.cache.set(projectId, { exceeded, ts: Date.now() });
      return exceeded;
    } catch (error) {
      logger.error("StorageQuotaManager: Redis read failed", error);
      return false; // fail-open
    }
  }
}

export const storageQuotaManager = StorageQuotaManager.getInstance();
export default storageQuotaManager;
