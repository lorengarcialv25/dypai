import { Hono } from "hono";
import { sql } from "../../core/db";
import { getUser, isMember, isChannelAdmin } from "./middleware";

const channels = new Hono();

channels.post("/", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const { name, type = "group", members = [] } = await c.req.json();
  if (!name) return c.json({ error: "Name is required" }, 400);

  if (type === "dm" && members.length === 1) {
    const [existing] = await sql`
      SELECT c.id, c.name, c.type FROM system.channels c
      WHERE c.type = 'dm'
        AND EXISTS (SELECT 1 FROM system.channel_members WHERE channel_id = c.id AND user_id = ${user.id}::uuid)
        AND EXISTS (SELECT 1 FROM system.channel_members WHERE channel_id = c.id AND user_id = ${members[0]}::uuid)
      LIMIT 1`;
    if (existing) return c.json({ ...existing, existing: true });
  }

  const id = `ch_${crypto.randomUUID().split("-")[0]}`;
  await sql`INSERT INTO system.channels (id, name, type, created_by) VALUES (${id}, ${name}, ${type}, ${user.id}::uuid)`;
  await sql`INSERT INTO system.channel_members (channel_id, user_id, role) VALUES (${id}, ${user.id}::uuid, 'admin')`;
  for (const m of members) await sql`INSERT INTO system.channel_members (channel_id, user_id) VALUES (${id}, ${m}::uuid) ON CONFLICT DO NOTHING`;
  return c.json({ id, name, type, members: [user.id, ...members] });
});

channels.get("/", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const rows = user.isAdmin
    ? await sql`SELECT c.*, (SELECT COUNT(*) FROM system.channel_members WHERE channel_id = c.id) as member_count FROM system.channels c ORDER BY c.updated_at DESC LIMIT 50`
    : await sql`SELECT c.*, (SELECT COUNT(*) FROM system.channel_members WHERE channel_id = c.id) as member_count FROM system.channels c WHERE c.type = 'public' OR EXISTS (SELECT 1 FROM system.channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ${user.id}::uuid) ORDER BY c.updated_at DESC LIMIT 50`;
  return c.json({ channels: rows });
});

channels.get("/:id", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const id = c.req.param("id");
  const [ch] = await sql`SELECT * FROM system.channels WHERE id = ${id}`;
  if (!ch) return c.json({ error: "Not found" }, 404);
  if (ch.type !== "public" && !user.isAdmin && !await isMember(user.id, id)) return c.json({ error: "Not a member" }, 403);
  const members = await sql`SELECT cm.user_id, cm.role, cm.joined_at, u.email FROM system.channel_members cm LEFT JOIN auth.users u ON u.id = cm.user_id WHERE cm.channel_id = ${id}`;
  return c.json({ ...ch, members });
});

channels.patch("/:id", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const id = c.req.param("id");
  if (!user.isAdmin && !(await isChannelAdmin(user.id, id))) return c.json({ error: "Forbidden" }, 403);
  const { name } = await c.req.json();
  if (name) await sql`UPDATE system.channels SET name = ${name}, updated_at = now() WHERE id = ${id}`;
  return c.json({ ok: true });
});

channels.delete("/:id", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const id = c.req.param("id");
  if (!user.isAdmin && !(await isChannelAdmin(user.id, id))) return c.json({ error: "Forbidden" }, 403);
  await sql`DELETE FROM system.channels WHERE id = ${id}`;
  return c.json({ ok: true });
});

export default channels;
