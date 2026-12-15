/**
 * What an app runs by itself, without anyone calling it: crons
 * (system.schedules) and bots whose trigger registers this server's address
 * with a provider (Telegram setWebhook, Twilio). Incoming webhooks (Stripe,
 * a form…) do not run by themselves: they only answer what is sent to the
 * address the provider has, so they are not listed here. The engine has no
 * polling triggers.
 *
 * An app imported from DYPAI cloud keeps running there until its owner
 * switches: here its crons start paused and its bots unregistered, or every
 * cron would run twice (an invoice sent twice, a Stripe sync done twice) and
 * the bot would be taken from the cloud app before the switch. The owner
 * turns them on the day of the switch: `./dypai schedules <app> on --all`, the
 * MCP tool set_schedules or the admin API (api/src/schedules.ts).
 *
 * Shared by the import (admin/commands/import.ts) and the admin API.
 */

type Sql = any;

/** Trigger node types whose activate() points a provider at this server. */
export const REGISTERING_TRIGGERS: Record<string, string> = { telegram_trigger: "Telegram", twilio_trigger: "Twilio" };

/** The registering trigger of an endpoint's workflow, if it has one. */
export function registeringTrigger(workflowCode: any): string | null {
  const nodes = Array.isArray(workflowCode?.nodes) ? workflowCode.nodes : [];
  for (const n of nodes) {
    const t = String(n?.node_type || n?.function || "").replace(/[.\-]/g, "_").toLowerCase();
    if (REGISTERING_TRIGGERS[t]) return t;
  }
  return null;
}

/** Bots the owner switched on on this server (survives a re-import, which replaces the app database). */
export async function ensureTriggersTable(registry: Sql) {
  await registry`
    CREATE TABLE IF NOT EXISTS selfhost_triggers_on (
      project_id uuid NOT NULL REFERENCES selfhost_apps(project_id) ON DELETE CASCADE,
      endpoint   text NOT NULL,
      PRIMARY KEY (project_id, endpoint)
    )`;
}

export interface ScheduleState { id: string; endpoint: string; cron: string; active: boolean }

/** Every cron of an app, with its endpoint's name. */
export async function readSchedules(db: Sql): Promise<ScheduleState[]> {
  const rows = await db`
    SELECT s.id::text AS id, e.name AS endpoint, s.cron_expression AS cron, s.is_active AS active
      FROM system.schedules s JOIN system.endpoints e ON e.id = s.endpoint_id
     ORDER BY e.name, s.created_at`.catch(() => [] as any[]);
  return rows.map((r: any) => ({ id: r.id, endpoint: r.endpoint, cron: r.cron, active: !!r.active }));
}

/**
 * Crons of a freshly restored app from DYPAI cloud: paused, except the ones
 * the owner already had running on this server before (a re-import passes
 * `before`, read from the database it replaces). Returns the ones it paused
 * (on in the cloud, off here).
 */
export async function holdSchedules(db: Sql, before: ScheduleState[] | null): Promise<ScheduleState[]> {
  const now = await readSchedules(db);
  const paused: ScheduleState[] = [];
  for (const s of now) {
    const prev = before?.find((b) => b.id === s.id) ?? before?.find((b) => b.endpoint === s.endpoint && b.cron === s.cron);
    const active = prev ? prev.active : false;
    if (active !== s.active) await db`UPDATE system.schedules SET is_active = ${active}, updated_at = now() WHERE id = ${s.id}::uuid`;
    if (s.active && !active) paused.push({ ...s, active: false });
  }
  return paused;
}
