/**
 * AI Agent Memory — Persistent conversation storage following the Vercel AI SDK pattern.
 *
 * Two tables in the project's database:
 *   - system.ai_chats:    Chat sessions (id, title, userId, endpointId, visibility)
 *   - system.ai_messages:  Messages within a chat (chatId, role, parts JSON, metadata)
 *
 * The `parts` column stores the Vercel AI SDK UIMessage format — an array of content parts
 * (text, tool-call, tool-result, etc.) instead of plain text. This makes `useChat()` work
 * out of the box without format conversion.
 *
 * Supports three modes:
 *   - none:    Stateless, no memory (default)
 *   - session: Memory keyed by chat_id / session_id
 *   - user:    Memory scoped to user_id (agent remembers user across sessions)
 */

import type { Sql } from "postgres";

// ─── Types ───────────────────────────────────────────────────────────

export interface MemoryMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  parts?: any[];
  tool_calls?: any;
}

export type MemoryMode = "none" | "session" | "user";

export interface MemoryConfig {
  mode: MemoryMode;
  /** Chat/session identifier */
  sessionId?: string;
  /** User ID from JWT */
  userId?: string;
  /** Endpoint/agent UUID */
  endpointId?: string;
  /** Number of recent messages to load (default 20) */
  window: number;
  /** Max tokens to load from memory (default 4000) */
  maxTokens: number;
}

// ─── Table auto-creation ─────────────────────────────────────────────

const CHATS_TABLE = "system.ai_chats";
const MESSAGES_TABLE = "system.ai_messages";

const ensuredTables = new WeakSet<Sql>();

async function ensureTables(sql: Sql): Promise<void> {
  if (ensuredTables.has(sql)) return;

  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS ${CHATS_TABLE} (
      id text PRIMARY KEY,
      user_id text,  -- TEXT (not UUID) — better-auth's auth.user.id is a nanoid
      endpoint_id text,
      title text NOT NULL DEFAULT 'New Chat',
      visibility text NOT NULL DEFAULT 'private',
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_ai_chats_user
      ON ${CHATS_TABLE} (user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ai_chats_endpoint
      ON ${CHATS_TABLE} (endpoint_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS ${MESSAGES_TABLE} (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_id text NOT NULL REFERENCES ${CHATS_TABLE}(id) ON DELETE CASCADE,
      role text NOT NULL,
      parts jsonb NOT NULL DEFAULT '[]',
      metadata jsonb,
      created_at timestamptz DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_ai_messages_chat
      ON ${MESSAGES_TABLE} (chat_id, created_at ASC);
  `);

  ensuredTables.add(sql);
}

// ─── Chat resolution ─────────────────────────────────────────────────

/**
 * Resolve or create a chat_id based on the memory config.
 * - session mode: chat_id = "ep:{endpointId}:session:{sessionId}"
 * - user mode:    chat_id = "ep:{endpointId}:user:{userId}"
 */
function resolveChatId(config: MemoryConfig): string | null {
  if (config.mode === "none") return null;
  const prefix = config.endpointId ? `ep:${config.endpointId}:` : "";
  if (config.mode === "session") {
    if (!config.sessionId) return null;
    return `${prefix}session:${config.sessionId}`;
  }
  if (config.mode === "user") {
    if (!config.userId) return null;
    return `${prefix}user:${config.userId}`;
  }
  return null;
}

async function ensureChat(sql: Sql, config: MemoryConfig, chatId: string): Promise<void> {
  await sql.unsafe(
    `INSERT INTO ${CHATS_TABLE} (id, user_id, endpoint_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET updated_at = now()`,
    [chatId, config.userId || null, config.endpointId || null],
  );
}

/**
 * Session-mode chats are keyed by a client-supplied sessionId, so a different
 * authenticated user must not reach another user's chat by reusing their
 * sessionId (M5 IDOR). Returns true when the chat is new (this caller will own
 * it), ownerless/anonymous (the sessionId is the only key), or owned by this
 * user; denies cross-user access. User-mode chats already embed the userId in
 * the id, so they always pass.
 */
async function userCanAccessChat(sql: Sql, chatId: string, userId?: string): Promise<boolean> {
  const rows = await sql.unsafe(
    `SELECT user_id FROM ${CHATS_TABLE} WHERE id = $1`,
    [chatId],
  );
  if (rows.length === 0) return true;
  const owner = (rows[0] as any).user_id ?? null;
  if (owner == null) return true;
  return owner === userId;
}

// ─── Token estimation ────────────────────────────────────────────────

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function trimByTokens(messages: MemoryMessage[], maxTokens: number): MemoryMessage[] {
  if (maxTokens <= 0) return messages;

  let totalTokens = 0;
  let cutoffIndex = messages.length;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msgTokens = estimateTokens(messages[i].content || "");
    if (totalTokens + msgTokens > maxTokens) {
      cutoffIndex = i + 1;
      break;
    }
    totalTokens += msgTokens;
    if (i === 0) cutoffIndex = 0;
  }

  return messages.slice(cutoffIndex);
}

// ─── Load messages ───────────────────────────────────────────────────

export async function loadMemory(
  sql: Sql,
  config: MemoryConfig,
): Promise<MemoryMessage[]> {
  const chatId = resolveChatId(config);
  if (!chatId) return [];

  await ensureTables(sql);

  // Session-mode chats are keyed by a client-supplied sessionId; never read a
  // chat that belongs to a different user (M5 IDOR).
  if (!(await userCanAccessChat(sql, chatId, config.userId))) return [];

  const rows = await sql.unsafe(
    `SELECT role, parts
     FROM ${MESSAGES_TABLE}
     WHERE chat_id = $1
     ORDER BY created_at ASC`,
    [chatId],
  );

  const allMessages: MemoryMessage[] = rows.map((r: any) => {
    // parts can be a JSON string, array, or null depending on DB driver/serialization
    let parts: any[] = [];
    if (Array.isArray(r.parts)) {
      parts = r.parts;
    } else if (typeof r.parts === "string") {
      try { parts = JSON.parse(r.parts); } catch { parts = []; }
    }

    const textContent = parts
      .filter((p: any) => p?.type === "text")
      .map((p: any) => p.text || "")
      .join("");

    return {
      role: r.role,
      content: textContent || "",
      parts,
    };
  });

  let trimmed = allMessages.slice(-config.window);
  trimmed = trimByTokens(trimmed, config.maxTokens);

  return trimmed;
}

// ─── Save messages ───────────────────────────────────────────────────

export async function saveToMemory(
  sql: Sql,
  config: MemoryConfig,
  messages: Array<{
    role: string;
    content: string;
    parts?: any[];
    tool_calls?: any;
    metadata?: Record<string, any>;
  }>,
): Promise<void> {
  const chatId = resolveChatId(config);
  if (!chatId || messages.length === 0) return;

  await ensureTables(sql);

  // Never write into a chat owned by a different user (M5 IDOR).
  if (!(await userCanAccessChat(sql, chatId, config.userId))) return;

  await ensureChat(sql, config, chatId);

  const values: string[] = [];
  const params: any[] = [];
  let paramIdx = 1;

  for (const msg of messages) {
    // Build parts array in Vercel AI SDK format
    const parts = msg.parts || [{ type: "text", text: msg.content }];

    values.push(
      `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++})`,
    );
    params.push(
      chatId,
      msg.role,
      JSON.stringify(parts),
      msg.metadata ? JSON.stringify(msg.metadata) : null,
    );
  }

  await sql.unsafe(
    `INSERT INTO ${MESSAGES_TABLE} (chat_id, role, parts, metadata)
     VALUES ${values.join(", ")}`,
    params,
  );

  // Update chat timestamp
  await sql.unsafe(
    `UPDATE ${CHATS_TABLE} SET updated_at = now() WHERE id = $1`,
    [chatId],
  );

  try {
    const { logger } = await import("../../../core/logger");
    logger.debug(`[Memory] Saved ${messages.length} messages to chat '${chatId}'`);
  } catch { /* ignore in test environments */ }
}

// ─── Clear memory ────────────────────────────────────────────────────

export async function clearMemory(
  sql: Sql,
  config: MemoryConfig,
): Promise<number> {
  const chatId = resolveChatId(config);
  if (!chatId) return 0;

  await ensureTables(sql);

  // Never delete a chat owned by a different user (M5 IDOR).
  if (!(await userCanAccessChat(sql, chatId, config.userId))) return 0;

  // Delete messages (cascade from chat)
  const result = await sql.unsafe(
    `DELETE FROM ${CHATS_TABLE} WHERE id = $1`,
    [chatId],
  );

  return result.count ?? 0;
}

// ─── Update chat title ───────────────────────────────────────────────

export async function updateChatTitle(
  sql: Sql,
  chatId: string,
  title: string,
): Promise<void> {
  await sql.unsafe(
    `UPDATE ${CHATS_TABLE} SET title = $1, updated_at = now() WHERE id = $2`,
    [title, chatId],
  );
}
