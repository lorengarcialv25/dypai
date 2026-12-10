import { Hono } from "hono";
import { sql } from "../../core/db";
import { getUser, isMember, isChannelAdmin } from "./middleware";

const members = new Hono();

members.get("/:id/members", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  if (!user.isAdmin && !await isMember(user.id, c.req.param("id"))) return c.json({ error: "Not a member" }, 403);
  const rows = await sql`SELECT cm.user_id, cm.role, cm.joined_at, cm.last_read_at, u.email FROM system.channel_members cm LEFT JOIN auth.users u ON u.id = cm.user_id WHERE cm.channel_id = ${c.req.param("id")} ORDER BY cm.joined_at`;
  return c.json({ members: rows });
});

members.post("/:id/members", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  if (!user.isAdmin && !await isChannelAdmin(user.id, c.req.param("id"))) return c.json({ error: "Only admin can add members" }, 403);
  const { user_ids } = await c.req.json();
  if (!Array.isArray(user_ids)) return c.json({ error: "user_ids array required" }, 400);
  for (const uid of user_ids) await sql`INSERT INTO system.channel_members (channel_id, user_id) VALUES (${c.req.param("id")}, ${uid}::uuid) ON CONFLICT DO NOTHING`;
  return c.json({ ok: true, added: user_ids.length });
});

members.delete("/:id/members/:userId", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const target = c.req.param("userId");
  if (target !== user.id && !user.isAdmin && !await isChannelAdmin(user.id, c.req.param("id"))) return c.json({ error: "No permission" }, 403);
  await sql`DELETE FROM system.channel_members WHERE channel_id = ${c.req.param("id")} AND user_id = ${target}::uuid`;
  return c.json({ ok: true });
});

members.patch("/:id/members/:userId", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  if (!user.isAdmin && !await isChannelAdmin(user.id, c.req.param("id"))) return c.json({ error: "Only admin can change roles" }, 403);
  const { role } = await c.req.json();
  if (!["admin", "member"].includes(role)) return c.json({ error: "Invalid role" }, 400);
  await sql`UPDATE system.channel_members SET role = ${role} WHERE channel_id = ${c.req.param("id")} AND user_id = ${c.req.param("userId")}::uuid`;
  return c.json({ ok: true });
});

members.post("/:id/join", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const [ch] = await sql`SELECT type FROM system.channels WHERE id = ${c.req.param("id")}`;
  if (!ch) return c.json({ error: "Not found" }, 404);
  if (ch.type !== "public") return c.json({ error: "Can only join public channels" }, 403);
  await sql`INSERT INTO system.channel_members (channel_id, user_id) VALUES (${c.req.param("id")}, ${user.id}::uuid) ON CONFLICT DO NOTHING`;
  return c.json({ ok: true });
});

members.post("/:id/leave", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  await sql`DELETE FROM system.channel_members WHERE channel_id = ${c.req.param("id")} AND user_id = ${user.id}::uuid`;
  return c.json({ ok: true });
});

members.post("/:id/read", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  await sql`UPDATE system.channel_members SET last_read_at = now() WHERE channel_id = ${c.req.param("id")} AND user_id = ${user.id}::uuid`;
  return c.json({ ok: true });
});

export default members;
