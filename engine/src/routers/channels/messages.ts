import { Hono } from "hono";
import { sql } from "../../core/db";
import { getUser, isMember } from "./middleware";

const messages = new Hono();

messages.post("/:id/messages", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const channelId = c.req.param("id");
  const { content, metadata } = await c.req.json();
  if (!content?.trim()) return c.json({ error: "Content is required" }, 400);

  const [ch] = await sql`SELECT type FROM system.channels WHERE id = ${channelId}`;
  if (!ch) return c.json({ error: "Channel not found" }, 404);
  if (ch.type === "public") await sql`INSERT INTO system.channel_members (channel_id, user_id) VALUES (${channelId}, ${user.id}::uuid) ON CONFLICT DO NOTHING`;
  else if (!user.isAdmin && !await isMember(user.id, channelId)) return c.json({ error: "Not a member" }, 403);

  const [msg] = await sql`
    INSERT INTO system.channel_messages (channel_id, user_id, content, metadata)
    VALUES (${channelId}, ${user.id}::uuid, ${content.trim()}, ${metadata ? JSON.stringify(metadata) : null}::jsonb)
    RETURNING id, channel_id, user_id, content, metadata, created_at`;
  await sql`UPDATE system.channels SET updated_at = now() WHERE id = ${channelId}`;
  await sql`UPDATE system.channel_members SET last_read_at = now() WHERE channel_id = ${channelId} AND user_id = ${user.id}::uuid`;
  return c.json({ message: { ...msg, sender_email: user.email } });
});

messages.get("/:id/messages", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const channelId = c.req.param("id");
  const limit = Math.min(parseInt(c.req.query("limit") || "50"), 200);
  const before = c.req.query("before");

  const [ch] = await sql`SELECT type FROM system.channels WHERE id = ${channelId}`;
  if (ch?.type !== "public" && !user.isAdmin && !await isMember(user.id, channelId)) return c.json({ error: "Not a member" }, 403);

  const rows = before
    ? await sql`SELECT m.*, u.email as sender_email FROM system.channel_messages m LEFT JOIN auth.users u ON u.id = m.user_id WHERE m.channel_id = ${channelId} AND m.deleted_at IS NULL AND m.created_at < ${before}::timestamptz ORDER BY m.created_at DESC LIMIT ${limit}`
    : await sql`SELECT m.*, u.email as sender_email FROM system.channel_messages m LEFT JOIN auth.users u ON u.id = m.user_id WHERE m.channel_id = ${channelId} AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT ${limit}`;
  await sql`UPDATE system.channel_members SET last_read_at = now() WHERE channel_id = ${channelId} AND user_id = ${user.id}::uuid`;
  return c.json({ messages: rows.reverse() });
});

messages.patch("/:id/messages/:msgId", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const { content } = await c.req.json();
  const [msg] = await sql`
    SELECT user_id FROM system.channel_messages
    WHERE id = ${c.req.param("msgId")}::uuid
      AND channel_id = ${c.req.param("id")}
      AND deleted_at IS NULL`;
  if (!msg) return c.json({ error: "Not found" }, 404);
  if (!user.isAdmin && String(msg.user_id) !== user.id) return c.json({ error: "Can only edit own messages" }, 403);
  const [updated] = await sql`
    UPDATE system.channel_messages SET content = ${content}, edited_at = now()
    WHERE id = ${c.req.param("msgId")}::uuid AND channel_id = ${c.req.param("id")}
    RETURNING id, content, edited_at`;
  return c.json({ message: updated });
});

messages.delete("/:id/messages/:msgId", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const [msg] = await sql`
    SELECT user_id FROM system.channel_messages
    WHERE id = ${c.req.param("msgId")}::uuid
      AND channel_id = ${c.req.param("id")}
      AND deleted_at IS NULL`;
  if (!msg) return c.json({ error: "Not found" }, 404);
  const canDelete = user.isAdmin || String(msg.user_id) === user.id || await (async () => { const [r] = await sql`SELECT role FROM system.channel_members WHERE channel_id = ${c.req.param("id")} AND user_id = ${user.id}::uuid`; return r?.role === "admin"; })();
  if (!canDelete) return c.json({ error: "No permission" }, 403);
  await sql`
    UPDATE system.channel_messages SET deleted_at = now(), content = '[deleted]'
    WHERE id = ${c.req.param("msgId")}::uuid AND channel_id = ${c.req.param("id")}`;
  return c.json({ ok: true });
});

messages.get("/:id/unread", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const [member] = await sql`SELECT last_read_at FROM system.channel_members WHERE channel_id = ${c.req.param("id")} AND user_id = ${user.id}::uuid`;
  if (!member) return c.json({ unread: 0 });
  const lastRead = member.last_read_at || '1970-01-01T00:00:00Z';
  const [result] = await sql`SELECT COUNT(*) as count FROM system.channel_messages WHERE channel_id = ${c.req.param("id")} AND deleted_at IS NULL AND created_at > ${lastRead}::timestamptz`;
  return c.json({ unread: parseInt(result.count) });
});

export default messages;
