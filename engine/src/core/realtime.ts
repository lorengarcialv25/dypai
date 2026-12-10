/**
 * Realtime — WebSocket server for live database change notifications.
 *
 * Architecture:
 *   PostgreSQL trigger → NOTIFY 'dypai_realtime' → Engine LISTEN → Broadcast to WebSocket clients
 *
 * Each client subscribes to specific tables with optional filters.
 * Auth is validated via JWT on connection. Clients only receive changes
 * from tables they have access to (respects RLS via user_id filtering).
 *
 * Usage from SDK:
 *   dypai.realtime.subscribe('tasks', { event: '*', filter: { user_id: userId } }, callback)
 */

import postgres from "postgres";
import { captureException } from "../sentry";
import { sql } from "./db";
import { validateToken } from "./security";
import { logger } from "./logger";
import { redisClient } from "./redis";
import { isPoolMode } from "./pool-mode";
import { getSettings } from "./config";
import { currentProjectId } from "./current-project";
import { runWithProjectContext } from "./project-context";
import type { ServerWebSocket } from "bun";
import { startDraftChangeListener } from "./draft-listener";
import {
  checkTableSubscribe,
  checkChannelSubscribe,
  recordMatchesFilter,
  ensurePoliciesSchema,
  policiesTableExists,
  startPolicyChangeListener,
  invalidatePolicyCache,
  type RealtimePolicy,
  type PolicyContext,
} from "./realtime-policies";

// ─── Types ───────────────────────────────────────────────────────

export interface RealtimeSubscription {
  table: string;
  event: "*" | "INSERT" | "UPDATE" | "DELETE";
  filter?: Record<string, any>;
  /**
   * Policy-driven SQL filter expression (with ${current_user_id}, etc.)
   * Evaluated per-row against each NOTIFY payload. `null` means "no
   * row-level filter — always visible once role/auth checks pass".
   */
  policyFilter?: string | null;
  /** Snapshot of the policy used at subscribe time (for debugging). */
  policyId?: string;
}

export interface RealtimeMessage {
  type: "change" | "subscribe" | "unsubscribe" | "error" | "connected" | "heartbeat"
    | "broadcast" | "presence_state" | "presence_diff";
  table?: string;
  event?: string;
  record?: any;
  old_record?: any;
  subscription_id?: string;
  channel?: string;
  payload?: any;
  presences?: Record<string, any>;
  joins?: Record<string, any>;
  leaves?: Record<string, any>;
  error?: string;
  timestamp?: string;
}

interface ClientState {
  userId: string;
  role: string;
  email?: string;
  projectId?: string;
  /** JWT exp (seconds). The socket is force-closed once past it (RT-11). */
  tokenExp?: number;
  subscriptions: Map<string, RealtimeSubscription>;
  channels: Set<string>;
  /** channel → this connection's presence ref (one per channel; supports tabs) */
  presenceRefs: Map<string, string>;
  /** Sliding-window message counter for rate limiting */
  msgCount: number;
  msgWindowStart: number;
}

// ─── Rate Limits ────────────────────────────────────────────────

const WS_MAX_MESSAGES_PER_SECOND = 20;
const WS_MAX_SUBSCRIPTIONS = 100;
const WS_MAX_CHANNELS = 50;
const WS_MAX_MESSAGE_BYTES = 256 * 1024; // 256 KB
// Connection caps (RT-10): generous defaults so no current app is affected; they
// only stop one tenant (or a flood) from exhausting the pod for its co-tenants.
const WS_MAX_CONNECTIONS_PER_PROJECT = 500;
const WS_MAX_CONNECTIONS_TOTAL = 10000;
// Live WebSocket connection count per project (drives the per-project cap).
const connectionsByProject = new Map<string, number>();

// Non-public schemas a NON-service-role client may subscribe to, by table. Chat
// history lives in system.channel_messages; everything else in the system schema
// (credentials, users, sessions, …) is off-limits over realtime.
const SYSTEM_REALTIME_ALLOWLIST = new Set<string>(["channel_messages"]);

function checkWsRateLimit(state: ClientState): boolean {
  const now = Date.now();
  if (now - state.msgWindowStart >= 1000) {
    state.msgCount = 1;
    state.msgWindowStart = now;
    return true;
  }
  state.msgCount++;
  return state.msgCount <= WS_MAX_MESSAGES_PER_SECOND;
}

// ─── Channels (for broadcast + presence) ─────────────────────────

const channels = new Map<string, Set<ServerWebSocket<any>>>();
// Presence keyed by channel → presenceRef (unique per connection) → entry
// This supports multiple tabs/connections per user
const presenceState = new Map<string, Map<string, { userId: string; presenceRef: string; data: any; joinedAt: string }>>();
let presenceRefCounter = 0;

/**
 * Tenant isolation (C6): channels/presence live in process-global Maps keyed by
 * channel name, so two projects using the same name (e.g. "chat") would share
 * the same group. Namespacing the INTERNAL key by projectId keeps them fully
 * isolated — locally and across pods (the Redis envelope carries this key).
 * Transparent to clients, which keep using the raw channel name. NUL separator
 * (illegal in channel names) avoids collisions.
 */
export function channelKey(projectId: string | undefined, channel: string): string {
  return projectId ? `${projectId}\u0000${channel}` : channel;
}

function joinChannel(ws: ServerWebSocket<any>, channel: string): void {
  const key = channelKey(clients.get(ws)?.projectId, channel);
  if (!channels.has(key)) channels.set(key, new Set());
  channels.get(key)!.add(ws);

  const state = clients.get(ws);
  if (state) state.channels.add(channel);
}

function leaveChannel(ws: ServerWebSocket<any>, channel: string): void {
  const key = channelKey(clients.get(ws)?.projectId, channel);
  channels.get(key)?.delete(ws);
  if (channels.get(key)?.size === 0) channels.delete(key);

  const state = clients.get(ws);
  if (state) state.channels.delete(channel);
}

// Unique ID for this pod instance — used to avoid echo in Redis Pub/Sub
const POD_ID = crypto.randomUUID().slice(0, 8);
const REDIS_REALTIME_CHANNEL = "dypai:realtime:broadcast";

function broadcastToLocalChannel(channel: string, message: any, excludeWs?: ServerWebSocket<any>): void {
  const members = channels.get(channel);
  if (!members) return;

  const json = JSON.stringify(message);
  for (const ws of members) {
    if (ws === excludeWs) continue;
    try { ws.send(json); } catch { /* disconnected */ }
  }
}

function broadcastToChannel(channel: string, message: any, excludeWs?: ServerWebSocket<any>): void {
  // Always broadcast to local clients first
  broadcastToLocalChannel(channel, message, excludeWs);

  // In pool mode, also publish to Redis so other pods receive it
  if (isPoolMode()) {
    const redis = redisClient.getClient();
    if (redis) {
      const envelope = JSON.stringify({ podId: POD_ID, channel, message });
      redis.publish(REDIS_REALTIME_CHANNEL, envelope).catch(() => {});
    }
  }
}

// ─── Redis Pub/Sub Subscriber (receives broadcasts from other pods) ──────

let redisSub: any = null;

async function startRedisPubSub(): Promise<void> {
  if (!isPoolMode() || redisSub) return;

  const redis = redisClient.getClient();
  if (!redis) {
    logger.warn("[Realtime] Redis not configured — cross-pod broadcast/presence disabled");
    return;
  }

  try {
    // ioredis requires a separate connection for subscribing. It auto-reconnects
    // and replays SUBSCRIBE on drops, so we only attach observability handlers
    // here (RT-8). redisSub is set only after subscribe() succeeds so a failure
    // stays retryable.
    const sub = redis.duplicate();

    sub.on("message", (channel: string, envelopeStr: string) => {
      if (channel !== REDIS_REALTIME_CHANNEL) return;
      try {
        const envelope = JSON.parse(envelopeStr);
        if (envelope.podId === POD_ID) return; // Skip echo
        broadcastToLocalChannel(envelope.channel, envelope.message);
      } catch { /* malformed message */ }
    });
    sub.on("error", (e: Error) => logger.warn("[Realtime] Redis pub/sub error:", e?.message || e));
    sub.on("end", () => logger.warn("[Realtime] Redis pub/sub connection ended; ioredis will reconnect + resubscribe"));

    await sub.subscribe(REDIS_REALTIME_CHANNEL);
    redisSub = sub;
    logger.info("[Realtime] Redis Pub/Sub active for cross-pod broadcast");
  } catch (err) {
    logger.warn("[Realtime] Failed to start Redis Pub/Sub:", err);
  }
}

// Start Redis Pub/Sub on import (pool mode only)
startRedisPubSub().catch(() => {});

// ─── Presence helpers ────────────────────────────────────────────

// Cross-pod presence (RT-4): each presence entry is mirrored to a Redis hash
// keyed by the namespaced channel, so the snapshot a joining client receives
// reflects EVERY pod, not just the one it landed on. The in-memory Map stays the
// source for live diffs and leave lookups. Clean joins/leaves keep Redis
// consistent; a crashed pod's entries linger only until the key TTL expires.
const PRESENCE_TTL_SECONDS = 3600;
function presenceRedisKey(nsChannel: string): string {
  return `dypai:rt:presence:${nsChannel}`;
}

/** Group presence entries by userId (one array per user — supports multi-tab). */
export function groupPresence(entries: Iterable<{ userId: string; [k: string]: any }>): Record<string, any[]> {
  const out: Record<string, any[]> = {};
  for (const p of entries) {
    if (!out[p.userId]) out[p.userId] = [];
    out[p.userId].push(p);
  }
  return out;
}

/**
 * Build the cross-pod roster from the Redis presence hash for a namespaced
 * channel. Falls back to the local entries if Redis is empty/unavailable.
 */
export async function presenceRosterFromRedis(
  redis: any,
  nsChannel: string,
  localFallback: Iterable<{ userId: string; [k: string]: any }>,
): Promise<Record<string, any[]>> {
  try {
    const all = await redis.hgetall(presenceRedisKey(nsChannel));
    const entries: any[] = [];
    for (const v of Object.values(all || {})) {
      try { entries.push(JSON.parse(v as string)); } catch { /* skip malformed */ }
    }
    if (entries.length > 0) return groupPresence(entries);
  } catch { /* fall through to local */ }
  return groupPresence(localFallback);
}

async function trackPresence(ws: ServerWebSocket<any>, channel: string, presenceData?: Record<string, any>): Promise<void> {
  const state = clients.get(ws);
  if (!state) return;

  const key = channelKey(state.projectId, channel);
  if (!presenceState.has(key)) presenceState.set(key, new Map());
  const channelPresence = presenceState.get(key)!;

  // Reuse this connection's existing ref for the channel so repeated presence
  // updates REPLACE the entry instead of orphaning it (no memory leak, no
  // duplicate "online" entries). One ref per (connection, channel) supports tabs.
  const existingRef = state.presenceRefs.get(channel);
  const presenceRef = existingRef || `${state.userId}:${++presenceRefCounter}`;
  state.presenceRefs.set(channel, presenceRef);

  const entry = {
    userId: state.userId,
    presenceRef,
    data: presenceData || {},
    joinedAt: existingRef
      ? channelPresence.get(existingRef)?.joinedAt || new Date().toISOString()
      : new Date().toISOString(),
  };
  channelPresence.set(presenceRef, entry);

  // Mirror to Redis so the snapshot below reflects ALL pods (RT-4). Best-effort.
  const redis = isPoolMode() ? redisClient.getClient() : null;
  if (redis) {
    redis.hset(presenceRedisKey(key), presenceRef, JSON.stringify(entry)).catch(() => {});
    redis.expire(presenceRedisKey(key), PRESENCE_TTL_SECONDS).catch(() => {});
  }

  // Roster sent to the (re)joining client: cross-pod from Redis in pool mode,
  // otherwise the local Map.
  const currentState = redis
    ? await presenceRosterFromRedis(redis, key, channelPresence.values())
    : groupPresence(channelPresence.values());
  try {
    ws.send(JSON.stringify({ type: "presence_state", channel, presences: currentState }));
  } catch { /* ignore */ }

  // Notify others about the join/update (cross-pod via Redis)
  broadcastToChannel(key, {
    type: "presence_diff",
    channel,
    joins: { [state.userId]: [entry] },
    leaves: {},
  }, ws);
}

function untrackPresence(ws: ServerWebSocket<any>, channel: string): void {
  const state = clients.get(ws);
  if (!state) return;

  const presenceRef = state.presenceRefs.get(channel);
  if (!presenceRef) return;
  state.presenceRefs.delete(channel);

  const key = channelKey(state.projectId, channel);
  // Drop from the cross-pod Redis roster too (best-effort) (RT-4).
  const redis = isPoolMode() ? redisClient.getClient() : null;
  if (redis) redis.hdel(presenceRedisKey(key), presenceRef).catch(() => {});

  const channelPresence = presenceState.get(key);
  if (!channelPresence) return;

  const entry = channelPresence.get(presenceRef);
  channelPresence.delete(presenceRef);
  if (channelPresence.size === 0) presenceState.delete(key);

  // Notify others about the leave
  if (entry) {
    broadcastToChannel(key, {
      type: "presence_diff",
      channel,
      joins: {},
      leaves: { [state.userId]: [entry] },
    });
  }
}

// ─── Subscription Manager ────────────────────────────────────────

const clients = new Map<ServerWebSocket<any>, ClientState>();

/**
 * Tenant isolation rule for realtime delivery: a DB change originating from
 * `sourceProjectId` may only reach a client subscribed under the same project.
 * An undefined value on either side means "don't cross-check" — dedicated mode
 * runs a single project and calls broadcastChange without a source.
 */
export function canDeliverToProject(
  sourceProjectId: string | undefined,
  clientProjectId: string | undefined,
): boolean {
  if (sourceProjectId && clientProjectId && sourceProjectId !== clientProjectId) return false;
  return true;
}

/**
 * RT-1: may `userId` read messages in `channelId`? Mirrors the REST channel layer
 * (routers/channels): public channels are readable by any authenticated user;
 * private channels require membership in system.channel_members. Pass the
 * project-scoped sql (call inside runWithProjectContext). Fails closed on error.
 */
export async function canReadChannel(sqlClient: any, channelId: string, userId: string): Promise<boolean> {
  try {
    const [ch] = await sqlClient`SELECT type FROM system.channels WHERE id = ${channelId}`;
    if (!ch) return false;
    if (ch.type === "public") return true;
    const [m] = await sqlClient`SELECT 1 FROM system.channel_members WHERE channel_id = ${channelId} AND user_id = ${userId}::uuid`;
    return !!m;
  } catch (err) {
    logger.debug("[Realtime] canReadChannel error:", err);
    return false;
  }
}

async function broadcastChange(table: string, event: string, record: any, oldRecord: any, truncated?: boolean, sourceProjectId?: string): Promise<void> {
  const message: RealtimeMessage = {
    type: "change",
    table,
    event: event as any,
    record: truncated ? undefined : record,
    old_record: truncated ? undefined : (oldRecord || undefined),
    timestamp: new Date().toISOString(),
  };
  if (truncated) (message as any).truncated = true;

  const json = JSON.stringify(message);

  // RT-7: memoize the row-level policy-filter result per (project, filter, role,
  // user) for THIS change, so N clients sharing a policy don't each hit the DB.
  const filterMemo = new Map<string, Promise<boolean>>();

  for (const [ws, state] of clients) {
    // Tenant isolation (pool mode): never deliver one project's DB changes to
    // another project's clients. Only enforced when both sides are known; the
    // dedicated-mode listener calls this without a sourceProjectId, so it is a
    // no-op there (single project, nothing to cross).
    if (!canDeliverToProject(sourceProjectId, state.projectId)) continue;
    for (const [, sub] of state.subscriptions) {
      if (sub.table !== table) continue;
      if (sub.event !== "*" && sub.event !== event) continue;

      let deliver = true;

      // Skip filter matching for truncated payloads — client must re-fetch
      if (!truncated) {
        const target = record || oldRecord;

        // Policy-driven row-level filter (new)
        if (sub.policyFilter && target && state.role !== "service_role") {
          const policyFilter = sub.policyFilter;
          const memoKey = JSON.stringify([state.projectId, policyFilter, state.role, state.userId]);
          try {
            let okP = filterMemo.get(memoKey);
            if (!okP) {
              okP = runWithProjectContext(state.projectId, () =>
                recordMatchesFilter(sql, policyFilter, {
                  userId: state.userId,
                  role: state.role,
                }, target),
              );
              filterMemo.set(memoKey, okP);
            }
            if (!(await okP)) deliver = false;
          } catch (err) {
            logger.debug("[Realtime] Policy filter evaluation error:", err);
            deliver = false;
          }
        }

        // Legacy client-provided filter (kept for backwards compat)
        if (deliver && sub.filter && target) {
          for (const [key, value] of Object.entries(sub.filter)) {
            // Fail closed: if the filtered column is ABSENT on the row, the filter
            // cannot be satisfied → do not deliver. (Previously a missing column
            // silently PASSED the filter, leaking every row of tables that lack
            // the column — e.g. the auto-injected user_id on a table that has no
            // user_id column.)
            if (target[key] === undefined || String(target[key]) !== String(value)) {
              deliver = false;
              break;
            }
          }
        }
      }

      if (!deliver) continue;

      try {
        ws.send(json);
      } catch {
        // Client disconnected, will be cleaned up
      }
      break; // Only send once per client even if multiple subs match
    }
  }
}

// ─── PostgreSQL LISTEN ───────────────────────────────────────────

// Dedicated mode: single LISTEN on the global sql connection
let listenerActive = false;

// Pool mode: per-project LISTEN connections (started on-demand when WebSocket clients connect)
// Entry is registered SYNCHRONOUSLY before the async connect (sql filled in
// later) so concurrent opens for the same project share one listener instead of
// racing to create duplicate LISTEN connections (RT-9).
const projectListeners = new Map<string, { sql: any | null; clientCount: number }>();

// Retry delays for initial connection failures (seconds)
const RETRY_DELAYS = [1, 2, 5, 10, 30];

function handleNotification(payload: string, source?: string): void {
  try {
    const data = JSON.parse(payload);
    broadcastChange(data.table, data.event, data.record, data.old_record, data.truncated, source)
      .catch((err) => logger.debug(`[Realtime] broadcastChange error${source ? ` (${source})` : ""}:`, err));
  } catch (err) {
    logger.debug(`[Realtime] Error parsing notification${source ? ` (${source})` : ""}:`, err);
  }
}

export async function startRealtimeListener(): Promise<void> {
  if (isPoolMode()) {
    logger.debug("[Realtime] Pool mode — per-project listeners (on-demand)");
    return;
  }

  if (listenerActive) return;

  // Best-effort: install the policies schema so new tables get deny-safe defaults.
  // Failures are tolerated (missing superuser, managed DB, etc.)
  ensurePoliciesSchema(sql).catch((e) =>
    logger.debug("[Realtime] ensurePoliciesSchema skipped:", e?.message || e),
  );

  // postgres.js auto-reconnects LISTEN on connection drop internally;
  // we only need retry logic for the initial connection attempt.
  const connect = async (attempt = 0): Promise<void> => {
    try {
      await sql.listen("dypai_realtime", (payload) => handleNotification(payload));
      // Also listen for policy changes so cache stays fresh across pods
      try {
        await sql.listen("realtime_policies_changed", () => invalidatePolicyCache());
      } catch { /* policies table may not exist yet — fine */ }
      // Layer 2.5: subscribe to draft changes so dev-<id>.dypai.dev pods drop
      // their stale draft cache the moment a `dypai_push` lands.
      startDraftChangeListener(sql).catch(() => {});
      listenerActive = true;
      logger.info("[Realtime] LISTEN dypai_realtime active");
    } catch (err) {
      logger.warn("[Realtime] Failed to start LISTEN:", err);
      const delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)] * 1000;
      logger.info(`[Realtime] Retrying in ${delay / 1000}s (attempt ${attempt + 1})...`);
      setTimeout(() => connect(attempt + 1).catch(() => {}), delay);
    }
  };

  await connect();
}

/**
 * Pool mode: start LISTEN on a project's DB when the first WebSocket client connects.
 * Reference-counted — stops when the last client disconnects.
 */
export async function startProjectListener(projectId: string): Promise<void> {
  if (!isPoolMode()) return;

  const existing = projectListeners.get(projectId);
  if (existing) {
    existing.clientCount++;
    return;
  }

  // Bound the number of dedicated per-project LISTEN connections a pod holds
  // open (each is one more Postgres connection). Past the cap we degrade
  // gracefully: the WS client still connects and works, it just won't receive
  // live table-change events for this project. Prevents a flood of new projects
  // from exhausting the DB's connection budget.
  if (projectListeners.size >= getSettings().REALTIME_MAX_PROJECT_LISTENERS) {
    logger.warn(
      `[Realtime] Project listener cap reached (${projectListeners.size}); not starting ` +
      `LISTEN for ${projectId}. Raise REALTIME_MAX_PROJECT_LISTENERS or add pods.`,
    );
    return;
  }

  // Register the entry SYNCHRONOUSLY before any await so two near-simultaneous
  // opens for the same project share ONE listener (RT-9). sql starts null and is
  // filled in once the connection is live.
  const entry: { sql: any | null; clientCount: number } = { sql: null, clientCount: 1 };
  projectListeners.set(projectId, entry);

  const connectProject = async (attempt = 0): Promise<void> => {
    // Bail if every client disconnected while we were (re)connecting.
    if (projectListeners.get(projectId) !== entry || entry.clientCount <= 0) return;
    try {
      const { getProjectConfig } = await import("./project-config");
      const config = await getProjectConfig(projectId);
      if (!config) {
        if (projectListeners.get(projectId) === entry) projectListeners.delete(projectId);
        return;
      }

      // `require("postgres")` devolvía el namespace del módulo ESM, no la
      // función por defecto, así que esto lanzaba "is not a function" y el
      // listener por proyecto NUNCA arrancaba. En modo pool (producción)
      // `startRealtimeListener` sale antes y TODO realtime pasa por aquí, de
      // modo que los eventos de cambio en tablas llevaban rotos desde abr-2026.
      // Se usa el import ESM de arriba, igual que el resto del engine (db.ts).
      const listenSql = postgres(config.database_url, {
        max: 1,
        idle_timeout: 0,
        connect_timeout: 10,
        onclose() {
          // postgres.js auto-reconnects LISTEN; log for visibility
          logger.info(`[Realtime] Connection recycled for project ${projectId}, auto-reconnecting...`);
        },
      });

      await listenSql.listen("dypai_realtime", (payload: string) => {
        handleNotification(payload, projectId);
      });
      try {
        await listenSql.listen("realtime_policies_changed", () => invalidatePolicyCache(projectId));
      } catch { /* may not exist yet */ }
      // Layer 2.5: per-project draft cache invalidation. The same dedicated
      // LISTEN connection handles both NOTIFYs — postgres.js multiplexes them.
      startDraftChangeListener(listenSql, projectId).catch(() => {});
      // Best-effort policies bootstrap for this project DB
      ensurePoliciesSchema(listenSql, projectId).catch(() => {});

      // If all clients left (entry removed) while connecting, discard the
      // connection instead of leaking it.
      if (projectListeners.get(projectId) !== entry || entry.clientCount <= 0) {
        try { await listenSql.end(); } catch { /* ignore */ }
        if (projectListeners.get(projectId) === entry) projectListeners.delete(projectId);
        return;
      }

      entry.sql = listenSql;
      logger.info(`[Realtime] LISTEN active for project ${projectId} (${projectListeners.size} projects)`);
    } catch (err) {
      logger.warn(`[Realtime] Failed to start LISTEN for ${projectId}:`, err);
      // Un WARN tragado es como este camino estuvo muerto 3 meses y medio sin
      // que nadie lo viera: el llamante hace `.catch(() => {})` y Sentry solo
      // recoge excepciones. Se reporta el PRIMER intento (no los reintentos,
      // para no inundar) para que un realtime caído sea visible de inmediato.
      if (attempt === 0) {
        captureException(err, {
          area: "realtime",
          phase: "start_project_listener",
          project_id: projectId,
        });
      }
      const delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)] * 1000;
      setTimeout(() => {
        // Retry only while this entry is still registered, wanted, and unconnected.
        if (projectListeners.get(projectId) === entry && entry.clientCount > 0 && !entry.sql) {
          connectProject(attempt + 1).catch(() => {});
        }
      }, delay);
    }
  };

  await connectProject();
}

/**
 * Pool mode: stop LISTEN when the last WebSocket client for a project disconnects.
 */
export async function stopProjectListener(projectId: string): Promise<void> {
  if (!isPoolMode()) return;

  const entry = projectListeners.get(projectId);
  if (!entry) return;

  entry.clientCount--;
  if (entry.clientCount <= 0) {
    projectListeners.delete(projectId);
    // sql may still be null if a disconnect raced an in-flight connect; the
    // connector sees the entry is gone and closes its own connection.
    if (entry.sql) {
      try { await entry.sql.end(); } catch { /* ignore */ }
    }
    logger.info(`[Realtime] LISTEN stopped for project ${projectId} (${projectListeners.size} remaining)`);
  }
}

/** Pool mode: number of projects currently holding a dedicated LISTEN connection. */
export function getRealtimeListenerCount(): number {
  return projectListeners.size;
}

// ─── SQL for trigger setup ───────────────────────────────────────

/**
 * SQL to install the realtime trigger on a table.
 * Called once per table when the first client subscribes.
 */
export function getRealtimeTriggerSQL(schema: string, tableName: string): string {
  const safeName = tableName.replace(/[^a-zA-Z0-9_]/g, "");
  const safeSchema = schema.replace(/[^a-zA-Z0-9_]/g, "");
  const funcName = `_dypai_notify_${safeSchema}_${safeName}`;
  const triggerName = `_dypai_realtime_${safeSchema}_${safeName}`;

  return `
    CREATE OR REPLACE FUNCTION ${safeSchema}.${funcName}()
    RETURNS trigger AS $$
    DECLARE
      payload jsonb;
      payload_text text;
    BEGIN
      payload = jsonb_build_object(
        'table', TG_TABLE_NAME,
        'schema', TG_TABLE_SCHEMA,
        'event', TG_OP,
        'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE row_to_json(NEW) END,
        'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE row_to_json(OLD) END
      );
      payload_text = payload::text;

      -- pg_notify has an 8000 byte hard limit; send metadata-only if exceeded
      IF octet_length(payload_text) > 7500 THEN
        payload = jsonb_build_object(
          'table', TG_TABLE_NAME,
          'schema', TG_TABLE_SCHEMA,
          'event', TG_OP,
          'truncated', true
        );
        payload_text = payload::text;
      END IF;

      PERFORM pg_notify('dypai_realtime', payload_text);
      RETURN COALESCE(NEW, OLD);
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS ${triggerName} ON ${safeSchema}.${safeName};
    CREATE TRIGGER ${triggerName}
    AFTER INSERT OR UPDATE OR DELETE ON ${safeSchema}.${safeName}
    FOR EACH ROW EXECUTE FUNCTION ${safeSchema}.${funcName}();
  `;
}

// Triggers installed on EVERY project DB at provisioning (project-independent
// skips, e.g. system.channel_messages). markTriggerInstalled records these.
const globalTriggers = new Set<string>();

// On-demand installs, namespaced by projectId so one project's install never
// suppresses another's in pool mode. Key: `${projectId}.${schema}.${tableName}`.
const triggersInstalled = new Set<string>();

/** Mark a table whose realtime trigger exists on every project DB (e.g., installed by ensureTables) */
export function markTriggerInstalled(schema: string, tableName: string): void {
  globalTriggers.add(`${schema}.${tableName}`);
}

async function ensureTrigger(tableName: string, schema: string = "public"): Promise<void> {
  // Project-independent skips (installed on every project DB at provisioning).
  if (globalTriggers.has(`${schema}.${tableName}`)) return;
  if (schema === "public" && globalTriggers.has(`system.${tableName}`)) return;

  // Per-project install cache. currentProjectId() resolves the subscriber's
  // project (pool mode, via the ALS context this runs in); a stable constant in
  // dedicated mode. This stops one project's install from suppressing another's.
  const projectId = currentProjectId() || "_dedicated";
  const key = `${projectId}.${schema}.${tableName}`;
  if (triggersInstalled.has(key)) return;
  if (schema === "public" && triggersInstalled.has(`${projectId}.system.${tableName}`)) return;

  // Validate names
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) {
    throw new Error(`Invalid table name for realtime: ${tableName}`);
  }
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid schema name for realtime: ${schema}`);
  }

  // Only allow public and system schemas
  if (schema !== "public" && schema !== "system") {
    throw new Error(`Realtime triggers only allowed on 'public' and 'system' schemas.`);
  }

  try {
    await sql.unsafe(getRealtimeTriggerSQL(schema, tableName));
    triggersInstalled.add(key);
    logger.info(`[Realtime] Trigger installed for: ${schema}.${tableName} (project ${projectId})`);
  } catch (err: any) {
    // If failed on public schema, try system schema as fallback
    if (schema === "public") {
      try {
        await sql.unsafe(getRealtimeTriggerSQL("system", tableName));
        triggersInstalled.add(`${projectId}.system.${tableName}`);
        logger.info(`[Realtime] Trigger installed for: system.${tableName} (project ${projectId}, fallback)`);
        return;
      } catch { /* also failed */ }
    }
    logger.warn(`[Realtime] Failed to install trigger for ${schema}.${tableName}: ${err.message}`);
    throw new Error(`Table '${schema}.${tableName}' not found or inaccessible.`);
  }
}

export const websocketHandlers = {
  // Prune dead / half-open connections: Bun closes a socket after 120s with no
  // inbound message. Clients send periodic heartbeats, so healthy idle
  // connections stay open; ghosts are reaped and release their per-project
  // LISTEN via close().
  idleTimeout: 120,

  open(ws: ServerWebSocket<any>) {
    const projectId = ws.data?.projectId || "unknown";

    // Connection caps (RT-10): reject a flood before it can starve co-tenants on
    // the pod. Close code 1013 = "try again later".
    const projCount = connectionsByProject.get(projectId) || 0;
    if (clients.size >= WS_MAX_CONNECTIONS_TOTAL || projCount >= WS_MAX_CONNECTIONS_PER_PROJECT) {
      try { ws.close(1013, "Too many realtime connections"); } catch { /* already closing */ }
      logger.warn(`[Realtime] Connection cap reached for project=${projectId} (proj=${projCount}, total=${clients.size})`);
      return;
    }

    const state: ClientState = {
      userId: ws.data?.userId || "anonymous",
      role: ws.data?.role || "authenticated",
      email: ws.data?.email,
      tokenExp: typeof ws.data?.exp === "number" ? ws.data.exp : undefined,
      subscriptions: new Map(),
      channels: new Set(),
      presenceRefs: new Map(),
      projectId,
      msgCount: 0,
      msgWindowStart: Date.now(),
    };
    clients.set(ws, state);
    connectionsByProject.set(projectId, projCount + 1);

    // Pool mode: start LISTEN for this project's DB (reference-counted)
    startProjectListener(projectId).catch(() => {});

    ws.send(JSON.stringify({
      type: "connected",
      timestamp: new Date().toISOString(),
    }));

    logger.debug(`[Realtime] Client connected: ${state.userId} project=${projectId} (${clients.size} total)`);
  },

  async message(ws: ServerWebSocket<any>, message: string | Buffer) {
    const state = clients.get(ws);
    if (!state) return;

    // RT-11: a revoked/expired token must stop streaming. The token is validated
    // once at upgrade; enforce its expiry on every message (heartbeats keep this
    // checked ~every 25s). Close code 1008 = policy violation.
    if (state.tokenExp && Date.now() >= state.tokenExp * 1000) {
      try { ws.send(JSON.stringify({ type: "error", error: "Token expired" })); } catch { /* ignore */ }
      try { ws.close(1008, "token expired"); } catch { /* ignore */ }
      return;
    }

    // Reject oversized messages
    const raw = typeof message === "string" ? message : message.toString();
    if (raw.length > WS_MAX_MESSAGE_BYTES) {
      ws.send(JSON.stringify({ type: "error", error: "Message too large", max_bytes: WS_MAX_MESSAGE_BYTES }));
      return;
    }

    // Rate limit: max messages per second per client
    if (!checkWsRateLimit(state)) {
      ws.send(JSON.stringify({ type: "error", error: "Rate limit exceeded", retry_after_ms: 1000 }));
      return;
    }

    try {
      const msg = JSON.parse(raw);

      switch (msg.type) {
        case "subscribe": {
          const { table, event = "*", filter, schema = "public" } = msg;
          if (!table) {
            ws.send(JSON.stringify({ type: "error", error: "Missing 'table' in subscribe" }));
            return;
          }

          if (state.subscriptions.size >= WS_MAX_SUBSCRIPTIONS) {
            ws.send(JSON.stringify({ type: "error", error: `Max ${WS_MAX_SUBSCRIPTIONS} subscriptions per connection` }));
            return;
          }

          // Policy-driven auth (new model) with legacy fallback for old DBs
          let policyFilter: string | null = null;
          let policyId: string | undefined;
          let legacySecureFilter: Record<string, any> | undefined;

          if (state.role === "service_role") {
            // Bypass policy checks entirely — service role sees everything.
            legacySecureFilter = { ...filter };
          } else if (schema !== "public") {
            // Non-public schemas are internal. A non-service role may only touch a
            // tight allowlist (chat lives in system.channel_messages); everything
            // else (system.credentials, system.users, sessions, …) is rejected so
            // clients can't subscribe to internal tables and receive their rows.
            if (!(schema === "system" && SYSTEM_REALTIME_ALLOWLIST.has(table))) {
              ws.send(JSON.stringify({ type: "error", error: `Subscriptions to ${schema}.${table} are not allowed` }));
              return;
            }
            if (table === "channel_messages") {
              // RT-1: chat is authorized by CHANNEL MEMBERSHIP (mirrors the REST
              // channel layer), never by sender identity. Require a channel_id and
              // verify the subscriber may read it, then deliver EVERY message in
              // that channel (filter by channel_id, never the auto user_id — that
              // scoped chat to the subscriber's OWN messages).
              const channelId = filter?.channel_id;
              if (!channelId) {
                ws.send(JSON.stringify({ type: "error", error: "channel_messages subscriptions require a channel_id filter" }));
                return;
              }
              const allowed = await runWithProjectContext(state.projectId, () =>
                canReadChannel(sql, String(channelId), state.userId),
              );
              if (!allowed) {
                ws.send(JSON.stringify({ type: "error", error: "Not a member of this channel" }));
                return;
              }
              legacySecureFilter = { channel_id: channelId };
            } else {
              const f: Record<string, any> = { ...filter };
              if (!f.user_id) f.user_id = state.userId;
              legacySecureFilter = f;
            }
          } else {
            const policiesExist = await runWithProjectContext(state.projectId, () =>
              policiesTableExists(sql),
            );
            if (!policiesExist) {
              logger.warn("[realtime] realtime_policies table missing — fallback to hardcoded user_id filter");
              const f: Record<string, any> = { ...filter };
              if (!f.user_id) f.user_id = state.userId;
              legacySecureFilter = f;
            } else {
              const check = await runWithProjectContext(state.projectId, () =>
                checkTableSubscribe(
                  sql,
                  table,
                  { userId: state.userId, role: state.role },
                  state.projectId || undefined,
                ),
              );
              if (!check.allowed) {
                ws.send(JSON.stringify({ type: "error", error: check.reason }));
                return;
              }
              policyFilter = check.resolvedFilter;
              policyId = check.policy.id;
              // Client may still narrow visibility further with its own filter
              legacySecureFilter = filter ? { ...filter } : undefined;
            }
          }

          // Ensure trigger is installed on the table
          try {
            await runWithProjectContext(state.projectId, () => ensureTrigger(table, schema));
          } catch (err: any) {
            ws.send(JSON.stringify({ type: "error", error: err.message }));
            return;
          }

          const subId = `${table}:${event}:${JSON.stringify(legacySecureFilter || policyId || "")}`;
          state.subscriptions.set(subId, {
            table,
            event,
            filter: legacySecureFilter,
            policyFilter,
            policyId,
          });

          ws.send(JSON.stringify({
            type: "subscribe",
            subscription_id: subId,
            table,
            event,
          }));

          logger.debug(`[Realtime] ${state.userId} subscribed to ${table} (${event}) policy=${policyId || "none"}`);
          break;
        }

        case "unsubscribe": {
          const { subscription_id } = msg;
          if (subscription_id) {
            state.subscriptions.delete(subscription_id);
          } else if (msg.table) {
            // Remove all subs for this table
            for (const [id, sub] of state.subscriptions) {
              if (sub.table === msg.table) state.subscriptions.delete(id);
            }
          }
          ws.send(JSON.stringify({ type: "unsubscribe", subscription_id }));
          break;
        }

        case "heartbeat": {
          ws.send(JSON.stringify({ type: "heartbeat", timestamp: new Date().toISOString() }));
          break;
        }

        // ── Broadcast: send messages to all clients in a channel ──
        case "join": {
          const { channel } = msg;
          if (!channel) { ws.send(JSON.stringify({ type: "error", error: "Missing 'channel' in join" })); return; }

          if (state.channels.size >= WS_MAX_CHANNELS) {
            ws.send(JSON.stringify({ type: "error", error: `Max ${WS_MAX_CHANNELS} channels per connection` }));
            return;
          }

          // Channel policy enforcement (new). Service role bypasses; if no
          // channel policies exist (table missing or no rows), default to
          // allow — channels are opt-in access control.
          if (state.role !== "service_role") {
            const policiesExist = await runWithProjectContext(state.projectId, () =>
              policiesTableExists(sql),
            );
            if (policiesExist) {
              const check = await runWithProjectContext(state.projectId, () =>
                checkChannelSubscribe(
                  sql,
                  channel,
                  { userId: state.userId, role: state.role },
                  state.projectId || undefined,
                ),
              );
              if (!check.allowed) {
                // Deny-by-default (C6): when channel policies exist, a no-match
                // is a deny — closes the previous fail-open.
                ws.send(JSON.stringify({ type: "error", error: check.reason }));
                return;
              }
            }
          }

          joinChannel(ws, channel);

          // Auto-track presence if requested
          if (msg.presence) {
            await trackPresence(ws, channel, typeof msg.presence === "object" ? msg.presence : undefined);
          }

          ws.send(JSON.stringify({ type: "join", channel }));
          logger.debug(`[Realtime] ${state.userId} joined channel: ${channel}`);
          break;
        }

        case "leave": {
          const { channel } = msg;
          if (!channel) return;
          untrackPresence(ws, channel);
          leaveChannel(ws, channel);
          ws.send(JSON.stringify({ type: "leave", channel }));
          break;
        }

        case "broadcast": {
          const { channel, event: bEvent, payload } = msg;
          if (!channel || !bEvent) {
            ws.send(JSON.stringify({ type: "error", error: "Missing 'channel' or 'event' in broadcast" }));
            return;
          }

          // Only broadcast to channel members
          if (!state.channels.has(channel)) {
            ws.send(JSON.stringify({ type: "error", error: `Not a member of channel '${channel}'. Join first.` }));
            return;
          }

          // Exclude sender unless `self: true` is explicitly requested
          broadcastToChannel(channelKey(state.projectId, channel), {
            type: "broadcast",
            channel,
            event: bEvent,
            payload,
            sender: state.userId,
            timestamp: new Date().toISOString(),
          }, msg.self ? undefined : ws);
          break;
        }

        // ── Presence: update your presence data ──
        case "presence": {
          const { channel, data: presenceData } = msg;
          if (!channel) return;
          // RT-12: must have joined (and passed the channel policy check) first —
          // mirrors broadcast. Closes the ungated standalone-presence path that
          // let a client enumerate/inject presence on any channel name.
          if (!state.channels.has(channel)) {
            ws.send(JSON.stringify({ type: "error", error: `Not a member of channel '${channel}'. Join first.` }));
            return;
          }
          await trackPresence(ws, channel, presenceData);
          break;
        }

        default:
          ws.send(JSON.stringify({ type: "error", error: `Unknown message type: ${msg.type}` }));
      }
    } catch (err: any) {
      ws.send(JSON.stringify({ type: "error", error: "Invalid message format" }));
    }
  },

  close(ws: ServerWebSocket<any>) {
    const state = clients.get(ws);

    // Clean up presence and channels
    if (state) {
      for (const channel of state.channels) {
        untrackPresence(ws, channel);
        leaveChannel(ws, channel);
      }
      // Pool mode: stop LISTEN if last client for this project
      if (state.projectId) {
        stopProjectListener(state.projectId).catch(() => {});
      }
      // Release the per-project connection count (RT-10).
      const pid = state.projectId || "unknown";
      const c = connectionsByProject.get(pid) || 0;
      if (c <= 1) connectionsByProject.delete(pid);
      else connectionsByProject.set(pid, c - 1);
    }

    clients.delete(ws);
    logger.debug(`[Realtime] Client disconnected: ${state?.userId || "unknown"} (${clients.size} remaining)`);
  },
};

// ─── Stats ───────────────────────────────────────────────────────

export function getRealtimeStats() {
  let totalSubscriptions = 0;
  const tableSubscribers: Record<string, number> = {};

  for (const [, state] of clients) {
    for (const [, sub] of state.subscriptions) {
      totalSubscriptions++;
      tableSubscribers[sub.table] = (tableSubscribers[sub.table] || 0) + 1;
    }
  }

  // Internal keys are namespaced `${projectId}\0${channel}` — render readable
  // (no NUL byte in the JSON) as `${projectId}/${channel}`.
  const activeChannels: Record<string, number> = {};
  for (const [name, members] of channels) {
    activeChannels[name.replace(String.fromCharCode(0), "/")] = members.size;
  }

  const presenceTracked: Record<string, number> = {};
  for (const [name, members] of presenceState) {
    presenceTracked[name.replace(String.fromCharCode(0), "/")] = members.size;
  }

  return {
    connectedClients: clients.size,
    totalSubscriptions,
    tableSubscribers,
    activeChannels,
    presenceTracked,
    triggersInstalled: Array.from(triggersInstalled),
    listenerActive,
  };
}
