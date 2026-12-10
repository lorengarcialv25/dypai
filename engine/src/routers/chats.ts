/**
 * Chat API — Endpoints for managing AI agent conversations.
 *
 * These routes allow the frontend/SDK to:
 *   - List user's chats
 *   - Get messages for a chat
 *   - Delete a chat
 *   - Update chat title/visibility
 *
 * Auth: JWT required (user sees only their own chats).
 * Service role: sees all chats.
 */

import { Hono } from "hono";
import { sql } from "../core/db";
import { validateToken, isServiceRoleToken } from "../core/security";
import { logger } from "../core/logger";

const chats = new Hono();

// ─── Auth middleware ──────────────────────────────────────────────────

async function getAuthUser(c: any): Promise<{ id: string; role: string; isAdmin: boolean } | null> {
  const authHeader = c.req.header("Authorization");
  if (!authHeader) return null;

  if (isServiceRoleToken(authHeader)) {
    return { id: "service_role", role: "service_role", isAdmin: true };
  }

  try {
    const payload = await validateToken(authHeader);
    return {
      id: payload.sub,
      role: payload.role || "authenticated",
      isAdmin: payload.role === "service_role",
    };
  } catch {
    return null;
  }
}

// ─── GET /chats — List user's chats ──────────────────────────────────

chats.get("/", async (c) => {
  const user = await getAuthUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);

  const endpoint_id = c.req.query("endpoint_id");
  const limit = Math.min(parseInt(c.req.query("limit") || "20"), 100);
  const offset = Math.max(parseInt(c.req.query("offset") || "0"), 0);

  try {
    let rows;
    if (user.isAdmin) {
      // Service role sees all chats
      rows = endpoint_id
        ? await sql`
            SELECT id, user_id, endpoint_id, title, visibility, created_at, updated_at,
              (SELECT COUNT(*) FROM system.ai_messages WHERE chat_id = c.id) as message_count
            FROM system.ai_chats c
            WHERE endpoint_id = ${endpoint_id}
            ORDER BY updated_at DESC
            LIMIT ${limit} OFFSET ${offset}`
        : await sql`
            SELECT id, user_id, endpoint_id, title, visibility, created_at, updated_at,
              (SELECT COUNT(*) FROM system.ai_messages WHERE chat_id = c.id) as message_count
            FROM system.ai_chats c
            ORDER BY updated_at DESC
            LIMIT ${limit} OFFSET ${offset}`;
    } else {
      // Regular user sees only their chats
      rows = endpoint_id
        ? await sql`
            SELECT id, user_id, endpoint_id, title, visibility, created_at, updated_at,
              (SELECT COUNT(*) FROM system.ai_messages WHERE chat_id = c.id) as message_count
            FROM system.ai_chats c
            WHERE user_id = ${user.id} AND endpoint_id = ${endpoint_id}
            ORDER BY updated_at DESC
            LIMIT ${limit} OFFSET ${offset}`
        : await sql`
            SELECT id, user_id, endpoint_id, title, visibility, created_at, updated_at,
              (SELECT COUNT(*) FROM system.ai_messages WHERE chat_id = c.id) as message_count
            FROM system.ai_chats c
            WHERE user_id = ${user.id}
            ORDER BY updated_at DESC
            LIMIT ${limit} OFFSET ${offset}`;
    }

    return c.json({ chats: rows });
  } catch (error: any) {
    logger.error("[Chats] Error listing chats:", error);
    return c.json({ error: error.message }, 500);
  }
});

// ─── GET /chats/:id/messages — Get messages for a chat ───────────────

chats.get("/:id/messages", async (c) => {
  const user = await getAuthUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);

  const chatId = c.req.param("id");
  const limit = Math.min(parseInt(c.req.query("limit") || "50"), 200);
  const offset = Math.max(parseInt(c.req.query("offset") || "0"), 0);

  try {
    // Verify ownership (unless service role)
    if (!user.isAdmin) {
      const [chat] = await sql`
        SELECT id FROM system.ai_chats WHERE id = ${chatId} AND user_id = ${user.id}`;
      if (!chat) return c.json({ error: "Chat not found" }, 404);
    }

    const messages = await sql`
      SELECT id, role, parts, metadata, created_at
      FROM system.ai_messages
      WHERE chat_id = ${chatId}
      ORDER BY created_at ASC
      LIMIT ${limit} OFFSET ${offset}`;

    return c.json({ messages });
  } catch (error: any) {
    logger.error("[Chats] Error getting messages:", error);
    return c.json({ error: error.message }, 500);
  }
});

// ─── PATCH /chats/:id — Update chat title/visibility ─────────────────

chats.patch("/:id", async (c) => {
  const user = await getAuthUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);

  const chatId = c.req.param("id");
  const body = await c.req.json();

  try {
    // Verify ownership
    if (!user.isAdmin) {
      const [chat] = await sql`
        SELECT id FROM system.ai_chats WHERE id = ${chatId} AND user_id = ${user.id}`;
      if (!chat) return c.json({ error: "Chat not found" }, 404);
    }

    const updates: string[] = [];
    const params: any[] = [];
    let paramIdx = 1;

    if (body.title !== undefined) {
      updates.push(`title = $${paramIdx++}`);
      params.push(body.title);
    }
    if (body.visibility !== undefined && ["public", "private"].includes(body.visibility)) {
      updates.push(`visibility = $${paramIdx++}`);
      params.push(body.visibility);
    }

    if (updates.length === 0) return c.json({ error: "Nothing to update" }, 400);

    updates.push("updated_at = now()");
    params.push(chatId);

    await sql.unsafe(
      `UPDATE system.ai_chats SET ${updates.join(", ")} WHERE id = $${paramIdx}`,
      params,
    );

    return c.json({ ok: true });
  } catch (error: any) {
    logger.error("[Chats] Error updating chat:", error);
    return c.json({ error: error.message }, 500);
  }
});

// ─── DELETE /chats/:id — Delete a chat and all messages ──────────────

chats.delete("/:id", async (c) => {
  const user = await getAuthUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);

  const chatId = c.req.param("id");

  try {
    // Verify ownership
    if (!user.isAdmin) {
      const [chat] = await sql`
        SELECT id FROM system.ai_chats WHERE id = ${chatId} AND user_id = ${user.id}`;
      if (!chat) return c.json({ error: "Chat not found" }, 404);
    }

    // CASCADE deletes messages
    await sql`DELETE FROM system.ai_chats WHERE id = ${chatId}`;

    return c.json({ ok: true });
  } catch (error: any) {
    logger.error("[Chats] Error deleting chat:", error);
    return c.json({ error: error.message }, 500);
  }
});

export default chats;
