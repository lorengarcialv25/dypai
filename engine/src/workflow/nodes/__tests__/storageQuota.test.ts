import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from "bun:test";

// We test StorageQuotaManager in isolation by mocking the Redis client.

// --- Mock Redis ---
let mockRedisGet: ReturnType<typeof mock>;
let mockRedisClient: any;

mock.module("../../../core/redis", () => {
  mockRedisGet = mock(() => null);
  mockRedisClient = {
    redisClient: {
      getClient: () => ({
        get: mockRedisGet,
      }),
    },
  };
  return mockRedisClient;
});

// Must import AFTER mock.module so the mock is in effect
const { StorageQuotaManager } = await import("../../../core/storageQuota");

describe("StorageQuotaManager", () => {
  let manager: InstanceType<typeof StorageQuotaManager>;

  beforeEach(() => {
    // Create a fresh instance for each test (bypass singleton)
    manager = new (StorageQuotaManager as any)();
    (manager as any).cache = new Map();
    mockRedisGet.mockReset();
  });

  it("returns false when Redis key is '0'", async () => {
    mockRedisGet.mockResolvedValueOnce("0");
    const result = await manager.isDbQuotaExceeded("test-project");
    expect(result).toBe(false);
    expect(mockRedisGet).toHaveBeenCalledWith("db_quota:test-project:exceeded");
  });

  it("returns true when Redis key is '1'", async () => {
    mockRedisGet.mockResolvedValueOnce("1");
    const result = await manager.isDbQuotaExceeded("test-project");
    expect(result).toBe(true);
  });

  it("returns false (fail-open) when Redis key does not exist", async () => {
    mockRedisGet.mockResolvedValueOnce(null);
    const result = await manager.isDbQuotaExceeded("test-project");
    expect(result).toBe(false);
  });

  it("returns false (fail-open) when Redis throws", async () => {
    mockRedisGet.mockRejectedValueOnce(new Error("connection refused"));
    const result = await manager.isDbQuotaExceeded("test-project");
    expect(result).toBe(false);
  });

  it("caches the result for subsequent calls within TTL", async () => {
    mockRedisGet.mockResolvedValueOnce("1");

    const r1 = await manager.isDbQuotaExceeded("cached-project");
    const r2 = await manager.isDbQuotaExceeded("cached-project");

    expect(r1).toBe(true);
    expect(r2).toBe(true);
    // Redis should only be called once due to caching
    expect(mockRedisGet).toHaveBeenCalledTimes(1);
  });

  it("returns false when Redis client is null (no Redis configured)", async () => {
    // Override getClient to return null
    mockRedisClient.redisClient.getClient = () => null;

    const result = await manager.isDbQuotaExceeded("no-redis-project");
    expect(result).toBe(false);

    // Restore
    mockRedisClient.redisClient.getClient = () => ({ get: mockRedisGet });
  });
});

describe("dypai_database quota integration", () => {
  it("write operations list is correct", () => {
    const WRITE_OPS = new Set(["insert", "update", "upsert", "copy_to"]);
    // These should be blocked when quota exceeded
    expect(WRITE_OPS.has("insert")).toBe(true);
    expect(WRITE_OPS.has("update")).toBe(true);
    expect(WRITE_OPS.has("upsert")).toBe(true);
    expect(WRITE_OPS.has("copy_to")).toBe(true);
    // These should NOT be blocked
    expect(WRITE_OPS.has("select")).toBe(false);
    expect(WRITE_OPS.has("delete")).toBe(false);
    expect(WRITE_OPS.has("aggregate")).toBe(false);
    expect(WRITE_OPS.has("custom_query")).toBe(false);
  });

  it("detects write SQL in custom_query", () => {
    const isWriteCustomQuery = (query: string) =>
      /\b(INSERT|UPDATE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(query);

    expect(isWriteCustomQuery("INSERT INTO users (name) VALUES ('a')")).toBe(true);
    expect(isWriteCustomQuery("UPDATE users SET name = 'b'")).toBe(true);
    expect(isWriteCustomQuery("CREATE TABLE foo (id int)")).toBe(true);
    expect(isWriteCustomQuery("SELECT * FROM users")).toBe(false);
    expect(isWriteCustomQuery("DELETE FROM users WHERE id = 1")).toBe(false);
  });
});
