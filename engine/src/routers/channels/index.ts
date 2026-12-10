/**
 * Channels Module — Built-in persistent messaging.
 *
 * Routes:
 *   POST   /channels                     — Create channel (group, dm, public)
 *   GET    /channels                     — List user's channels + public channels
 *   GET    /channels/:id                 — Get channel detail with members
 *   PATCH  /channels/:id                 — Update channel name/metadata
 *   DELETE /channels/:id                 — Delete channel
 *
 *   GET    /channels/:id/members         — List members
 *   POST   /channels/:id/members         — Add members (admin)
 *   DELETE /channels/:id/members/:userId — Remove member
 *   PATCH  /channels/:id/members/:userId — Change member role
 *   POST   /channels/:id/join            — Join public channel
 *   POST   /channels/:id/leave           — Leave channel
 *   POST   /channels/:id/read            — Mark as read
 *
 *   POST   /channels/:id/messages        — Send message
 *   GET    /channels/:id/messages        — Get history (with pagination)
 *   PATCH  /channels/:id/messages/:msgId — Edit message
 *   DELETE /channels/:id/messages/:msgId — Delete message (soft)
 *   GET    /channels/:id/unread          — Unread count
 */

import { Hono } from "hono";
import channels from "./channels";
import members from "./members";
import messages from "./messages";
import { getUser } from "./middleware";
import { sql } from "../../core/db";

const channelsRouter = new Hono();

/**
 * GET /channels/users?q=<search> — Look up project users for member selection.
 * RT-18: this used to dump up to 100 users' id+email to ANY authenticated caller
 * (email enumeration of the whole project). A non-admin now MUST pass a search
 * query (>=2 chars) — a lookup, not a directory dump; project admins may browse.
 * Returns only id + email. MUST be registered before sub-routers (otherwise /:id
 * catches "users").
 */
channelsRouter.get("/users", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);

  const q = (c.req.query("q") || c.req.query("search") || "").trim();
  if (!user.isAdmin && q.length < 2) {
    return c.json({ users: [], requiresSearch: true });
  }

  const rows = q
    ? await sql`
        SELECT id, email FROM auth.users
        WHERE email IS NOT NULL AND email ILIKE ${"%" + q + "%"}
        ORDER BY email ASC
        LIMIT 20`
    : await sql`
        SELECT id, email FROM auth.users
        WHERE email IS NOT NULL
        ORDER BY created_at DESC
        LIMIT 100`;
  return c.json({ users: rows });
});

// Mount sub-routers
channelsRouter.route("/", channels);
channelsRouter.route("/", members);
channelsRouter.route("/", messages);

export default channelsRouter;
