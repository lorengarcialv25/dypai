/**
 * What an app runs by itself: its crons and its bots (Telegram, Twilio), and
 * switching them on/off. `./dypai schedules`, the MCP tools list_schedules /
 * set_schedules. An app imported from DYPAI cloud arrives with them paused
 * (admin/lib/automations.ts): this is how its owner turns them on the day of
 * the switch.
 *
 *   GET  /v1/apps/:app/schedules    {schedules: [...], bots: [...]}
 *   POST /v1/apps/:app/schedules    {on: true|false, name?: "<endpoint>", all?: true}
 */
import { appDb, engineFetch, env, HttpError, registry, type App } from "./box";

const ADMIN_LIB = env("SELFHOST_ADMIN_DIR", "/opt/dypai-api/selfhost-admin");
type Lib = typeof import("../../admin/lib/automations");
let libPromise: Promise<Lib> | null = null;
const lib = (): Promise<Lib> => (libPromise ??= import(`${ADMIN_LIB}/lib/automations.ts`));

export async function listSchedules(app: App) {
  const l = await lib();
  await l.ensureTriggersTable(registry);
  const db = appDb(app.db_name);
  const rows = await db`
    SELECT e.name AS endpoint, s.cron_expression AS cron, s.timezone, s.is_active AS active, s.last_run_at, s.last_status
      FROM system.schedules s JOIN system.endpoints e ON e.id = s.endpoint_id
     ORDER BY e.name, s.created_at`;
  const on = new Set((await registry`SELECT endpoint FROM selfhost_triggers_on WHERE project_id = ${app.project_id}::uuid`).map((r: any) => r.endpoint));
  const eps = await db`SELECT name, workflow_code FROM system.endpoints WHERE is_active AND workflow_code::text ~ '_trigger' ORDER BY name`;
  const bots = eps.flatMap((e: any) => {
    const t = l.registeringTrigger(e.workflow_code);
    return t ? [{ endpoint: e.name, provider: l.REGISTERING_TRIGGERS[t], active: on.has(e.name) }] : [];
  });
  return {
    schedules: rows.map((r: any) => ({ endpoint: r.endpoint, cron: r.cron, timezone: r.timezone, active: r.active, last_run_at: r.last_run_at, last_status: r.last_status })),
    bots,
  };
}

export async function setSchedules(app: App, b: any) {
  if (typeof b?.on !== "boolean") throw new HttpError(400, "on (true or false) is required");
  const name = b.name ? String(b.name) : "";
  if (!name && b.all !== true) throw new HttpError(400, "give the name of a scheduled task or bot, or all: true");
  const l = await lib();
  await l.ensureTriggersTable(registry);
  const db = appDb(app.db_name);
  const before = await listSchedules(app);
  const crons = before.schedules.filter((s) => !name || s.endpoint === name);
  const bots = before.bots.filter((x) => !name || x.endpoint === name);
  if (name && !crons.length && !bots.length) throw new HttpError(404, `'${name}' has no scheduled task or bot (see the list: ./dypai schedules ${app.slug})`);

  if (crons.length) {
    await db`
      UPDATE system.schedules s SET is_active = ${b.on}, payload = payload - 'off_in_file', version = version + 1, updated_at = now()
        FROM system.endpoints e
       WHERE e.id = s.endpoint_id AND s.is_active <> ${b.on} AND (${name} = '' OR e.name = ${name})`;
    const r = await engineFetch(app, "/internal/schedules/sync", { body: { full_resync: true } });
    if (!r.ok) throw new HttpError(502, `saved, but the engine did not re-arm the crons: ${JSON.stringify(r.json).slice(0, 200)} (./dypai sync-schedules ${app.slug})`);
  }
  const errors: string[] = [];
  for (const x of bots) {
    if (x.active === b.on) continue;
    const [ep] = await db`SELECT id::text FROM system.endpoints WHERE name = ${x.endpoint}`;
    const r = b.on
      ? await engineFetch(app, "/internal/triggers/sync", { body: { endpoint_id: ep.id } })
      : await engineFetch(app, `/internal/triggers/${ep.id}/deactivate`, { method: "POST", body: {} });
    if (!r.ok) { errors.push(`${x.endpoint}: ${JSON.stringify(r.json).slice(0, 200)}`); continue; }
    if (b.on) await registry`INSERT INTO selfhost_triggers_on (project_id, endpoint) VALUES (${app.project_id}::uuid, ${x.endpoint}) ON CONFLICT DO NOTHING`;
    else await registry`DELETE FROM selfhost_triggers_on WHERE project_id = ${app.project_id}::uuid AND endpoint = ${x.endpoint}`;
  }
  return { ...(await listSchedules(app)), ...(errors.length ? { errors } : {}) };
}
