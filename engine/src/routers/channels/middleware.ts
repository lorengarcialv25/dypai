import { validateToken, isServiceRoleToken } from "../../core/security";
import { sql } from "../../core/db";
import { markTriggerInstalled } from "../../core/realtime";
import type { AuthUser } from "./types";

export async function getUser(c: any): Promise<AuthUser | null> {
  const auth = c.req.header("Authorization");
  if (!auth) return null;
  if (isServiceRoleToken(auth)) return { id: "service_role", role: "service_role", isAdmin: true };
  try {
    const p = await validateToken(auth);
    return { id: p.sub, email: p.email, role: p.role || "authenticated", isAdmin: p.role === "service_role" || p.app_metadata?.role === "admin" };
  } catch { return null; }
}

export async function isMember(userId: string, channelId: string): Promise<boolean> {
  const [r] = await sql`SELECT 1 FROM system.channel_members WHERE channel_id = ${channelId} AND user_id = ${userId}::uuid`;
  return !!r;
}

export async function isChannelAdmin(userId: string, channelId: string): Promise<boolean> {
  const [r] = await sql`SELECT role FROM system.channel_members WHERE channel_id = ${channelId} AND user_id = ${userId}::uuid`;
  return r?.role === "admin";
}

// Channel tables/triggers are provisioned during project DB initialization.
// Mark the system table so the realtime listener does not attempt runtime setup.
markTriggerInstalled("system", "channel_messages");
