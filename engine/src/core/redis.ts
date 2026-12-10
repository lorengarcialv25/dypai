import Redis from "ioredis";
import { getSettings } from "./config";
import { logger } from "./logger";
import { buildRedisConnection } from "./redis-connection";

const settings = getSettings();

class RedisClient {
  private static instance: RedisClient;
  private client: Redis | null = null;

  private constructor() {
    this.initializeRedis();
  }

  public static getInstance(): RedisClient {
    if (!RedisClient.instance) {
      RedisClient.instance = new RedisClient();
    }
    return RedisClient.instance;
  }

  private initializeRedis() {
    if (!settings.REDIS_URL && !settings.REDIS_SENTINELS) return;

    try {
      const connection = buildRedisConnection({
        maxRetriesPerRequest: 3,
        connectTimeout: 5000,
      });
      this.client = new Redis(connection);

      this.client.on("connect", () => {
        logger.info("Redis connected");
      });

      this.client.on("reconnecting", () => {
        logger.warn("Redis reconnecting...");
      });

      this.client.on("error", (err) => {
        logger.error("Redis error", err.message);
      });
    } catch (error) {
      logger.error("Redis initialization failed", error);
      this.client = null;
    }
  }

  public getClient(): Redis | null {
    return this.client;
  }
}

export const redisClient = RedisClient.getInstance();
export default redisClient;
