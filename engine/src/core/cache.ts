import { redisClient } from "./redis";
import { requestProjectIdStorage, requestDraftModeStorage } from "./db";
import { logger } from "./logger";
import { isPoolMode } from "./pool-mode";

const ENDPOINT_INVALIDATION_CHANNEL = "endpoint_cache:invalidate";
let endpointInvalidationSub: ReturnType<NonNullable<ReturnType<typeof redisClient.getClient>>["duplicate"]> | null = null;

// TTL por defecto: 5 minutos (300 segundos)
// Balance entre rendimiento y tiempo de propagación de cambios
const DEFAULT_TTL_SECONDS = 300;

// Prefijos para las keys de caché
const CACHE_PREFIX = {
  ENDPOINT: "cache:endpoint:",
  WORKFLOW: "cache:workflow:",
};

// Layer 2 ENVIRONMENTS_PLAN.md — keep live and preview cache strictly
// separated by namespacing the latter under `:draft:`. This way:
//   - Promoting a draft only needs to invalidate the LIVE namespace.
//   - Discarding a draft only needs to invalidate the DRAFT namespace.
//   - A live request never reads a stale draft entry and vice versa.
function scopedKey(prefix: string, id: string): string {
  const projectId = requestProjectIdStorage.getStore();
  const draftMode = requestDraftModeStorage.getStore() === true;
  const modeSegment = draftMode ? "draft:" : "";
  if (projectId) return `p:${projectId}:${modeSegment}${prefix}${id}`;
  return `${modeSegment}${prefix}${id}`;
}

// Project-scoped cache key forced to a specific mode. Used by the admin
// invalidation endpoint to wipe one side without affecting the other.
function scopedKeyForMode(prefix: string, id: string, mode: "live" | "draft", projectId?: string): string {
  const pid = projectId || requestProjectIdStorage.getStore();
  const modeSegment = mode === "draft" ? "draft:" : "";
  if (pid) return `p:${pid}:${modeSegment}${prefix}${id}`;
  return `${modeSegment}${prefix}${id}`;
}

// Caché en memoria como fallback si Redis no está disponible
const memoryCache = new Map<string, { data: any; expiresAt: number }>();

// Limpieza periódica de caché en memoria (cada 30s)
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of memoryCache) {
    if (value.expiresAt < now) {
      memoryCache.delete(key);
    }
  }
}, 30000);

async function getFromRedis(key: string): Promise<{ available: boolean; value: any | null }> {
  const redis = redisClient.getClient();
  if (!redis) return { available: false, value: null };

  try {
    const data = await redis.get(key);
    return { available: true, value: data ? JSON.parse(data) : null };
  } catch (error) {
    logger.debug(`Cache get error for ${key}`, error);
    return { available: false, value: null };
  }
}

async function setToRedis(key: string, data: any, ttlSeconds: number): Promise<void> {
  const redis = redisClient.getClient();
  if (!redis) return;

  try {
    await redis.setex(key, ttlSeconds, JSON.stringify(data));
  } catch (error) {
    logger.debug(`Cache set error for ${key}`, error);
  }
}

async function deleteFromRedis(pattern: string): Promise<void> {
  const redis = redisClient.getClient();
  if (!redis) return;

  try {
    const keys = await redis.keys(pattern);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  } catch (error) {
    logger.debug(`Cache delete error for ${pattern}`, error);
  }
}

function getFromMemory(key: string): any | null {
  const cached = memoryCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt < Date.now()) {
    memoryCache.delete(key);
    return null;
  }
  return cached.data;
}

function setToMemory(key: string, data: any, ttlSeconds: number): void {
  memoryCache.set(key, {
    data,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

function deleteFromMemory(prefix: string): void {
  for (const key of memoryCache.keys()) {
    if (key.startsWith(prefix)) {
      memoryCache.delete(key);
    }
  }
}

// API pública

export async function getCachedEndpoint(nameOrId: string): Promise<any | null> {
  const key = scopedKey(CACHE_PREFIX.ENDPOINT, nameOrId);

  // Intentar Redis primero
  const fromRedis = await getFromRedis(key);
  if (fromRedis.available) return fromRedis.value;
  // In pool mode correctness wins over the local fallback: if Redis is down,
  // force the caller to reload from the project DB instead of serving a stale
  // workflow that another replica may already have replaced.
  if (isPoolMode()) return null;

  // Fallback a memoria
  return getFromMemory(key);
}

export async function setCachedEndpoint(
  nameOrId: string,
  endpoint: any,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): Promise<void> {
  const key = scopedKey(CACHE_PREFIX.ENDPOINT, nameOrId);

  // Guardar en Redis
  await setToRedis(key, endpoint, ttlSeconds);

  // También en memoria como backup
  setToMemory(key, endpoint, ttlSeconds);
}

export async function getCachedWorkflow(workflowId: string): Promise<any | null> {
  const key = scopedKey(CACHE_PREFIX.WORKFLOW, workflowId);

  const fromRedis = await getFromRedis(key);
  if (fromRedis.available) return fromRedis.value;
  if (isPoolMode()) return null;

  return getFromMemory(key);
}

export async function setCachedWorkflow(
  workflowId: string,
  workflow: any,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): Promise<void> {
  const key = scopedKey(CACHE_PREFIX.WORKFLOW, workflowId);

  await setToRedis(key, workflow, ttlSeconds);
  setToMemory(key, workflow, ttlSeconds);
}

// Invalidación de caché (útil cuando se actualiza un endpoint/workflow).
//
// `mode` (Layer 2) defaults to `"current"`, which respects the AsyncLocalStorage
// draftMode of the calling request. The admin HTTP endpoint passes an explicit
// mode so a control-plane call (`promote-drafts` / `discard-drafts`) can wipe
// just one of the two namespaces without entering a draft request context.
//
//   - "live"    → invalidates the live cache only.
//   - "draft"   → invalidates the draft (preview) cache only.
//   - "all"     → invalidates BOTH (e.g. on full project reload).
//   - "current" → respects requestDraftModeStorage (default behaviour, used by
//                 in-process invalidations after a write).
//
// `projectId` (Layer 2.5) lets callers outside a request context (e.g. the
// pool-mode draft NOTIFY listener) target a specific project's cache slice.
// When omitted we fall back to requestProjectIdStorage like before.
export async function invalidateEndpointCache(
  nameOrId?: string,
  mode: "current" | "live" | "draft" | "all" = "current",
  projectId?: string,
): Promise<void> {
  const targetProjectId = projectId || requestProjectIdStorage.getStore();
  const modesToHit: Array<"live" | "draft"> =
    mode === "all"
      ? ["live", "draft"]
      : mode === "live" || mode === "draft"
      ? [mode]
      : [requestDraftModeStorage.getStore() === true ? "draft" : "live"];

  for (const m of modesToHit) {
    if (nameOrId) {
      const key = scopedKeyForMode(CACHE_PREFIX.ENDPOINT, nameOrId, m, projectId);
      await deleteFromRedis(key);
      memoryCache.delete(key);
    } else {
      const prefix = scopedKeyForMode(CACHE_PREFIX.ENDPOINT, "*", m, projectId).replace("*", "");
      await deleteFromRedis(prefix + "*");
      deleteFromMemory(prefix);
    }
  }
  const redis = redisClient.getClient();
  if (redis && targetProjectId) {
    try {
      await redis.publish(ENDPOINT_INVALIDATION_CHANNEL, JSON.stringify({
        project_id: targetProjectId,
        name_or_id: nameOrId || null,
        mode,
        ts: Date.now(),
      }));
    } catch (error) {
      logger.warn("[endpoint-cache] failed to publish invalidation", error);
    }
  }
}

/** Fan out endpoint cache eviction to every pool-engine replica. */
export async function startEndpointCacheInvalidationSubscriber(): Promise<void> {
  if (!isPoolMode() || endpointInvalidationSub) return;
  const redis = redisClient.getClient();
  if (!redis) return;
  try {
    endpointInvalidationSub = redis.duplicate();
    endpointInvalidationSub.on("message", (channel: string, payload: string) => {
      if (channel !== ENDPOINT_INVALIDATION_CHANNEL) return;
      try {
        const parsed = JSON.parse(payload) as {
          project_id?: string;
          name_or_id?: string | null;
          mode?: "current" | "live" | "draft" | "all";
        };
        if (!parsed.project_id) return;
        const modes: Array<"live" | "draft"> = parsed.mode === "draft"
          ? ["draft"]
          : parsed.mode === "live"
            ? ["live"]
            : ["live", "draft"];
        for (const targetMode of modes) {
          if (parsed.name_or_id) {
            memoryCache.delete(scopedKeyForMode(
              CACHE_PREFIX.ENDPOINT,
              parsed.name_or_id,
              targetMode,
              parsed.project_id,
            ));
          } else {
            const prefix = scopedKeyForMode(
              CACHE_PREFIX.ENDPOINT,
              "*",
              targetMode,
              parsed.project_id,
            ).replace("*", "");
            deleteFromMemory(prefix);
          }
        }
      } catch {
        // Malformed messages are ignored; Redis TTL remains the final guard.
      }
    });
    endpointInvalidationSub.on("error", (error: Error) => {
      logger.warn("[endpoint-cache] Redis invalidation subscriber error", error.message);
    });
    await endpointInvalidationSub.subscribe(ENDPOINT_INVALIDATION_CHANNEL);
    logger.info("[endpoint-cache] Redis invalidation subscriber ready");
  } catch (error) {
    logger.warn("[endpoint-cache] failed to start invalidation subscriber", error);
    try { endpointInvalidationSub?.disconnect(); } catch {}
    endpointInvalidationSub = null;
  }
}

export async function invalidateWorkflowCache(workflowId?: string): Promise<void> {
  if (workflowId) {
    const key = scopedKey(CACHE_PREFIX.WORKFLOW, workflowId);
    await deleteFromRedis(key);
    memoryCache.delete(key);
  } else {
    const prefix = scopedKey(CACHE_PREFIX.WORKFLOW, "*").replace("*", "");
    await deleteFromRedis(prefix + "*");
    deleteFromMemory(prefix);
  }
}

// Estadísticas de caché
export function getCacheStats() {
  return {
    memoryEntries: memoryCache.size,
    redisAvailable: redisClient.getClient() !== null,
  };
}
