#!/usr/bin/env bun
/**
 * DYPAI self-host — MCP server (stdio) and CLI, in one dependency-free file.
 * Runs with Bun or Node >= 22.18. Needs `tar` (macOS, Linux and Windows 10+ have it).
 *
 *   DYPAI_URL=https://admin.example.com DYPAI_TOKEN=... bun dypai-mcp.ts          MCP server
 *   DYPAI_URL=... DYPAI_TOKEN=... bun dypai-mcp.ts pull tienda [--dir ./tienda]  CLI
 *
 * The folder of each app lives on this computer (default ~/dypai-apps/<app>);
 * the box keeps every pushed version.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const VERSION = "1.0.0";
const BASE = (process.env.DYPAI_URL || "").replace(/\/+$/, "");
const TOKEN = process.env.DYPAI_TOKEN || "";
const APPS_DIR = process.env.DYPAI_APPS_DIR || join(homedir(), "dypai-apps");
/** Kept out of every push (the box ignores them too). */
const EXCLUDES = ["node_modules", "dist", ".git", ".env", ".env.*", ".DS_Store", "._*", "*.log", ".vite", ".dypai-box"];

// ─── HTTP ────────────────────────────────────────────────────────────────────

class ApiError extends Error {
  data: any;
  constructor(message: string, data: any) { super(message); this.data = data; }
}

async function api(method: string, path: string, opts: { json?: unknown; body?: Uint8Array; raw?: boolean } = {}): Promise<any> {
  if (!BASE || !TOKEN) throw new Error("DYPAI_URL and DYPAI_TOKEN must be set (the box address, e.g. https://admin.example.com, and the token from ./dypai token)");
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  let body: any;
  if (opts.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.json); }
  if (opts.body) { headers["content-type"] = "application/gzip"; body = opts.body; }
  const res = await fetch(`${BASE}${path}`, { method, headers, body });
  if (opts.raw && res.ok) return { bytes: new Uint8Array(await res.arrayBuffer()), headers: res.headers };
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) throw new ApiError(typeof data === "object" && data?.error ? data.error : `HTTP ${res.status}: ${text.slice(0, 300)}`, data);
  return data;
}

function tar(args: string[], input?: Uint8Array): Promise<Uint8Array> {
  return new Promise((ok, fail) => {
    // COPYFILE_DISABLE: macOS tar would add ._* metadata files and xattrs.
    const p = spawn("tar", args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => err.push(d));
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok(new Uint8Array(Buffer.concat(out))) : fail(new Error(`tar: ${Buffer.concat(err).toString().trim()}`))));
    if (input) p.stdin.end(Buffer.from(input)); else p.stdin.end();
  });
}

// ─── Operations (shared by MCP and CLI) ──────────────────────────────────────

/** App names are what the box accepts (a name like ".." must never become a local folder to empty). */
function checkApp(app: unknown): string {
  if (typeof app !== "string" || !/^[a-z0-9-]{1,40}$/.test(app)) throw new Error(`invalid app name ${JSON.stringify(app)} (see list_apps)`);
  return app;
}
const folderOf = (app: string, folder?: string) => resolve(folder || join(APPS_DIR, checkApp(app)));
const hasAppFiles = (dir: string) => existsSync(dir) && readdirSync(dir).some((f) => !EXCLUDES.includes(f) && f !== ".gitkeep");

async function pull(app: string, folder?: string, overwrite = false) {
  const dir = folderOf(app, folder);
  if (hasAppFiles(dir) && !overwrite) {
    throw new Error(`${dir} already has files. Pulling replaces them with the server's latest version (unpushed edits are lost): call again with overwrite: true, or push first.`);
  }
  const { bytes, headers } = await api("GET", `/v1/apps/${checkApp(app)}/pull`, { raw: true });
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (!EXCLUDES.includes(f)) rmSync(join(dir, f), { recursive: true, force: true });
  await tar(["-xzf", "-", "-C", dir], bytes);
  return { app, folder: dir, version: Number(headers.get("x-dypai-version")), next: "Read AGENTS.md in the folder, edit, then push." };
}

async function push(app: string, folder?: string, message = "", migrate = true) {
  const dir = folderOf(app, folder);
  if (!existsSync(join(dir, "dypai")) || !statSync(join(dir, "dypai")).isDirectory()) {
    throw new Error(`${dir} has no dypai/ folder. Pull the app first (pull ${app}).`);
  }
  const tgz = await tar(["-czf", "-", ...EXCLUDES.map((e) => `--exclude=${e}`), "-C", dir, "."]);
  const q = new URLSearchParams({ message: message || "push", migrate: migrate ? "1" : "0" });
  return api("POST", `/v1/apps/${checkApp(app)}/push?${q}`, { body: tgz });
}

// ─── Moving an app from DYPAI cloud ─────────────────────────────────────────

type Progress = (step: number, total: number, message: string) => void;
const IMPORT_STEPS = ["download", "verify", "database", "register", "done"];

/**
 * Starts (code) or keeps waiting for (job) an import from DYPAI cloud on the
 * server, reporting every log line as progress. The code goes to the server in
 * the request body only: never in a URL, a log line or a command line.
 */
async function importFromCloud(a: any, progress?: Progress) {
  let job = typeof a.job === "string" ? a.job : "";
  if (!job) {
    const code = String(a.code || "").trim();
    if (!code) throw new Error("code is required: the move code from «Llévate tu app» in DYPAI (dypai-move-…)");
    const started = await api("POST", "/v1/import-cloud", { json: { code, app: a.app || undefined, domain: a.domain || undefined, schedules_on: a.schedules_on === true } });
    job = started.id;
  }
  const waitMs = Number(a.wait_ms) || Number(process.env.DYPAI_IMPORT_WAIT_MS) || 9 * 60_000;
  const deadline = Date.now() + waitMs;
  let seen = Number(a.seen) || 0;
  for (;;) {
    const s = await api("GET", `/v1/import-cloud/${encodeURIComponent(job)}`);
    const step = Math.max(0, IMPORT_STEPS.indexOf(s.step)) + 1;
    for (; seen < s.log.length; seen++) progress?.(step, IMPORT_STEPS.length, s.log[seen]);
    if (s.state === "done") {
      return {
        state: "done", app: s.app, web: s.web, api: s.api, log: s.log.slice(-60),
        next: "Tell the person, in plain words, that their app is now on their server (give the web address) with its users, data, files and keys, and read them any warning in the log. Then: list_apps, pull, and check it with test_endpoint.",
      };
    }
    if (s.state === "failed") throw new Error(`${s.error}\n\nLast steps:\n${s.log.slice(-15).join("\n")}`);
    if (Date.now() > deadline) {
      return { state: "running", job, seen, step: s.step, next: `Still importing (big apps take a while). Call import_from_cloud again with {job: "${job}", seen: ${seen}} to keep waiting.` };
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const ops = {
  list_apps: () => api("GET", "/v1/apps"),
  pull: (a: any) => pull(a.app, a.folder, a.overwrite === true),
  push: (a: any) => push(a.app, a.folder, a.message, a.migrate !== false),
  versions: (a: any) => api("GET", `/v1/apps/${checkApp(a.app)}/versions`),
  restore: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/restore`, { json: { n: Number(a.version) } }),
  migrate: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/migrate`, { json: {} }),
  deploy: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/deploy`, { json: { rollback: a.rollback === true } }),
  execute_sql: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/sql`, { json: { query: a.query, confirm: a.confirm === true } }),
  test_endpoint: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/test`, { json: { endpoint: a.endpoint, method: a.method, body: a.body, as: a.as, debug: a.debug === true } }),
  logs: (a: any) => api("GET", `/v1/apps/${checkApp(a.app)}/logs?limit=${Number(a.limit) || 20}`),
  list_web_origins: (a: any) => api("GET", `/v1/apps/${checkApp(a.app)}/origins`),
  add_web_origin: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/origins`, { json: { origin: a.origin } }),
  remove_web_origin: (a: any) => api("DELETE", `/v1/apps/${checkApp(a.app)}/origins?origin=${encodeURIComponent(String(a.origin || ""))}`),
  list_schedules: (a: any) => api("GET", `/v1/apps/${checkApp(a.app)}/schedules`),
  set_schedules: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/schedules`, { json: { on: a.on === true, name: a.name || undefined, all: a.all === true } }),
  // Keys of the app's services. Values go to the server and are never read back.
  list_credentials: async (a: any) => {
    const app = checkApp(a.app);
    const [credentials, secrets, auth] = await Promise.all([
      api("GET", `/v1/apps/${app}/credentials`), api("GET", `/v1/apps/${app}/secrets`), api("GET", `/v1/apps/${app}/auth`),
    ]);
    return { credentials, secrets, sign_in: auth.providers, note: "Values are never shown. Use a credential by its name (credential: <name>) and a secret as ${secrets.NAME} / ref.secret(\"NAME\")." };
  },
  credential_types: async (a: any) => {
    const types = await api("GET", `/v1/apps/${checkApp(a.app)}/credentials/types`);
    if (a.type) return types.find((t: any) => t.type === a.type) ?? { error: `unknown type ${a.type}`, types: types.map((t: any) => t.type) };
    return types.map((t: any) => ({ type: t.type, name: t.name, fields: t.fields.map((f: any) => f.name + (f.required ? "*" : "")).join(", "), ...(t.oauth2 ? { oauth2: true } : {}) }));
  },
  save_credential: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/credentials`, { json: { name: a.name, type: a.type, data: a.data } }),
  delete_credential: (a: any) => api("DELETE", `/v1/apps/${checkApp(a.app)}/credentials?name=${encodeURIComponent(String(a.name || ""))}`),
  save_secret: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/secrets`, { json: { name: a.name, value: a.value } }),
  delete_secret: (a: any) => api("DELETE", `/v1/apps/${checkApp(a.app)}/secrets?name=${encodeURIComponent(String(a.name || ""))}`),
  set_sign_in: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/auth/${encodeURIComponent(String(a.provider || ""))}`,
    { json: { client_id: a.client_id, client_secret: a.client_secret, enabled: a.enabled !== false } }),
  sign_in_status: (a: any) => api("GET", `/v1/apps/${checkApp(a.app)}/auth`),
  // The app's own domain (mitienda.com). Hosts stay pending until their DNS points at the server.
  list_domains: (a: any) => api("GET", `/v1/apps/${checkApp(a.app)}/domains`),
  add_domain: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/domains`,
    { json: { domain: a.domain, main: a.main, www: a.www === false ? false : undefined } }),
  check_domain: (a: any) => api("POST", `/v1/apps/${checkApp(a.app)}/domains/check`, { json: { domain: a.domain || undefined } }),
  remove_domain: (a: any) => api("DELETE", `/v1/apps/${checkApp(a.app)}/domains?domain=${encodeURIComponent(String(a.domain || ""))}`),
  how_to: async (a: any) => howTo(a.topic),
  import_from_cloud: (a: any, progress?: Progress) => importFromCloud(a, progress),
} as Record<string, (a: any, progress?: Progress) => Promise<any>>;

// ─── MCP ─────────────────────────────────────────────────────────────────────

const appArg = { app: { type: "string", description: "App name (see list_apps)" } };
const folderArg = { folder: { type: "string", description: `Local folder of the app. Default: ${APPS_DIR}/<app>` } };
const tool = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) =>
  ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } });

const TOOLS = [
  tool("list_apps", "List the apps on the DYPAI server, with their web and API addresses."),
  tool("pull", "Download the latest version of an app into its local folder. The folder contains AGENTS.md: read it before editing. Replaces local files (asks for overwrite:true if the folder is not empty).",
    { ...appArg, ...folderArg, overwrite: { type: "boolean", description: "Replace existing local files (unpushed edits are lost)" } }, ["app"]),
  tool("push", "Send the local folder to the server and make it live: compiles every endpoint (if anything fails, nothing changes and you get the errors), applies new migrations, publishes, and saves a new version.",
    { ...appArg, ...folderArg, message: { type: "string", description: "What changed, in a few words (shown in versions)" }, migrate: { type: "boolean", description: "Apply new dypai/migrations first (default true)" } }, ["app"]),
  tool("versions", "List the saved versions of an app (newest first).", appArg, ["app"]),
  tool("restore", "Bring back an old version: it is pushed again as a new version (the database is not rolled back). Pull afterwards to update the local folder.",
    { ...appArg, version: { type: "integer", description: "Version number from versions" } }, ["app", "version"]),
  tool("migrate", "Apply the database migrations (dypai/migrations/*.sql) of the latest pushed version that are not applied yet. push already does this.", appArg, ["app"]),
  tool("deploy", "Build the web of the latest pushed version (Vite, npm run build) and publish it. rollback:true puts the previous web back instantly.",
    { ...appArg, rollback: { type: "boolean" } }, ["app"]),
  tool("execute_sql", "Run SQL on the app database. Read-only unless confirm:true; before using confirm, tell the user what will change and get their OK. Table changes belong in migrations, not here.",
    { ...appArg, query: { type: "string" }, confirm: { type: "boolean", description: "Allow statements that change data" } }, ["app", "query"]),
  tool("test_endpoint", "Call an endpoint of the app and return the response (and the execution trace if it failed). As admin by default; as:'public' calls it like an anonymous visitor. debug:true returns every node's output.",
    { ...appArg, endpoint: { type: "string" }, method: { type: "string" }, body: { type: "object", description: "Input (query string for GET)" }, as: { type: "string", enum: ["admin", "public"] }, debug: { type: "boolean" } }, ["app", "endpoint"]),
  tool("logs", "Recent executions of the app (API calls, crons, webhooks) with errors.", { ...appArg, limit: { type: "integer" } }, ["app"]),
  tool("list_web_origins", "Webs of the app hosted somewhere else (Vercel, Netlify, Hostinger…) that may call its API with the visitor's session.", appArg, ["app"]),
  tool("add_web_origin", "Allow the app's web hosted somewhere else (e.g. https://mitienda.vercel.app) to call its API signed in. Needed when the web is not served by this server: without it the browser blocks the calls (CORS, credentials). Only the exact address (https, no path).",
    { ...appArg, origin: { type: "string", description: "e.g. https://mitienda.com" } }, ["app", "origin"]),
  tool("remove_web_origin", "Stop allowing a web hosted elsewhere. Ask the person first.", { ...appArg, origin: { type: "string" } }, ["app", "origin"]),
  tool("list_schedules", "What the app runs by itself: scheduled tasks (crons) and bots (Telegram, Twilio), on or off. An app moved from DYPAI cloud arrives with them OFF, because the cloud app still runs them.", appArg, ["app"]),
  tool("set_schedules", "Switch on (on:true) or off scheduled tasks and bots: one by its endpoint name, or all:true. For an app moved from DYPAI cloud, do it only the day of the switch, after the person switched them off in DYPAI cloud: on in both places they run twice (a payment sync, an email…). Ask the person first.",
    { ...appArg, on: { type: "boolean" }, name: { type: "string", description: "Endpoint name of one scheduled task or bot" }, all: { type: "boolean" } }, ["app", "on"]),
  tool("list_credentials", "What the app has saved: credentials (keys of services like OpenAI, Stripe, Resend), project secrets and social sign-in (Google…). Names and types only: values are never returned.", appArg, ["app"]),
  tool("credential_types", "Kinds of credential the server knows (openai, anthropic, gemini, stripe, resend, http_request…) and their fields (* = required). With type: the full field list of that kind.",
    { ...appArg, type: { type: "string" } }, ["app"]),
  tool("save_credential", "Save (or replace) a credential of the app, e.g. {type:'openai', name:'openai', data:{apiKey:'sk-...'}}. Only with a key the user gave you for this. Endpoints use it by name (credential: <name>). The value is stored encrypted and can never be read back (not by you either).",
    { ...appArg, name: { type: "string", description: "Short name, e.g. 'openai' or 'stripe'" }, type: { type: "string", description: "From credential_types" }, data: { type: "object", description: "Fields of the type, e.g. {apiKey: '...'}" } }, ["app", "name", "type", "data"]),
  tool("delete_credential", "Delete a credential by name. Endpoints that use it stop working: ask the user first.", { ...appArg, name: { type: "string" } }, ["app", "name"]),
  tool("save_secret", "Save (or replace) a project secret: a named value endpoints read as ${secrets.NAME} (YAML) or ref.secret(\"NAME\") (flows), anywhere in a node (URL, header, body). Use it for values that are not a whole credential (a webhook secret, a client id + secret pair…).",
    { ...appArg, name: { type: "string", description: "UPPER_CASE, e.g. STRIPE_WEBHOOK_SECRET" }, value: { type: "string" } }, ["app", "name", "value"]),
  tool("delete_secret", "Delete a project secret by name. Ask the user first.", { ...appArg, name: { type: "string" } }, ["app", "name"]),
  tool("set_sign_in", "Turn on (or off with enabled:false) 'Sign in with Google' (or github, apple, discord, microsoft) for the app's users, with the OAuth client id and secret the user created. sign_in_status gives the callback URL the user must paste in the provider's console first.",
    { ...appArg, provider: { type: "string", enum: ["google", "github", "apple", "discord", "microsoft"] }, client_id: { type: "string" }, client_secret: { type: "string" }, enabled: { type: "boolean" } }, ["app", "provider"]),
  tool("sign_in_status", "Social sign-in providers of the app (on/off) and the callback URL to paste in each provider's console.", appArg, ["app"]),
  tool("import_from_cloud", "Move an app from DYPAI cloud to this server with the move code the person got in DYPAI («Llévate tu app» → «Preparar mi app»; it looks like dypai-move-…). Downloads it and brings everything: users (they stay signed in), data, files, keys of services and the web. Takes minutes; reports progress. Running it again with a newer code of the same app updates it (do that right before switching the domain). Read how_to {topic:'move_from_cloud'} first.",
    { code: { type: "string", description: "The move code, dypai-move-…" }, app: { type: "string", description: "Optional name for the app on this server (default: its name in the cloud)" }, domain: { type: "string", description: "Optional web address for it (default: <app>.<server domain>)" }, schedules_on: { type: "boolean", description: "Only if the person asks: bring its scheduled tasks and bots already ON. By default they arrive paused (the cloud app still runs them) and are switched on the day of the switch with set_schedules" }, job: { type: "string", description: "Only to keep waiting for an import that was still running" }, seen: { type: "integer", description: "With job: log lines already reported" } }),
  tool("list_domains", "The app's own domains (e.g. mitienda.com, www.mitienda.com): state (pending = waiting for its DNS, active = live), the record to create for each (type A, name, value = this server's IP) and what the last check saw.", appArg, ["app"]),
  tool("add_domain", "Connect the person's own domain to an app. Accepts what they typed (https://, slashes and capitals are cleaned). For mitienda.com it also adds www.mitienda.com, which redirects to the one they typed (main:'www'|'apex' picks the other way; www:false adds only that host). The domain stays pending (nothing is served or certified) until its public DNS points at this server; the answer has the records to create, what the domain points to now and what to delete. Read how_to {topic:'domain'} first.",
    { ...appArg, domain: { type: "string", description: "What the person typed, e.g. mitienda.com" }, main: { type: "string", enum: ["www", "apex"], description: "Optional: which address is the main one (the other redirects)" }, www: { type: "boolean", description: "false: do not add the www/no-www pair" } }, ["app", "domain"]),
  tool("check_domain", "Ask the public DNS now whether the app's own domain(s) point at this server. Hosts that do go live at once (HTTPS certificate included); the answer says, per host, ok / waiting / elsewhere (and where) / mixed, in plain words, and https_ready. Pending domains are also re-checked by the server every few minutes.",
    { ...appArg, domain: { type: "string", description: "Optional: only this domain (and its www pair)" } }, ["app"]),
  tool("remove_domain", "Disconnect an own domain (and its www/no-www pair) from the app. The app keeps working at its <app>.<server domain> address. Ask the person first.",
    { ...appArg, domain: { type: "string" } }, ["app", "domain"]),
  tool("how_to", "Step-by-step recipes for this server: apps, move_from_cloud, domain (connect my own domain), edit_endpoint, web, connect_service (openrouter, openai, resend, stripe, google sign-in), undo, why_failing, stuck. Read the relevant one before doing something new. Without topic: the list.",
    { topic: { type: "string" } }),
];

const INSTRUCTIONS = `dypai-box: tools to build and run apps on the user's own DYPAI server. (If tools named dypai from DYPAI cloud are also connected, they are a different place: for apps on this server use only these.) The user is usually NOT technical: talk in their language, in plain everyday words (no jargon: say "your app's address", not "endpoint URL"), and never ask them to run commands or open files. You do the work; ask them only for decisions and for keys they must create themselves (explain in one sentence where to get each one).
Workflow: list_apps → pull → read AGENTS.md in the folder → edit files → push → test_endpoint → deploy (only if the web changed). Every push is a saved version: versions/restore undo a change. logs explains failures.
Keys of services (AI, email, payments, Google sign-in): save_credential / save_secret / set_sign_in with the key the user pastes; values can never be read back. Moving an app from DYPAI cloud: the person gives you a move code (dypai-move-…) → import_from_cloud {code} (read how_to move_from_cloud first).
Their own domain (mitienda.com, also the one they had in DYPAI cloud): add_domain → tell them exactly which records to create where they bought it → check_domain (read how_to domain first).
Before something new, read how_to (topics: apps, move_from_cloud, domain, edit_endpoint, web, connect_service, undo, why_failing, stuck).`;

// ─── Recipes (how_to) ────────────────────────────────────────────────────────

/** how_to {topic:"domain"}. Same steps and provider menus as the panel («Dominios», panel-ui/src/lib/domain-providers.ts). */
const DOMAIN_GUIDE = `Connect the person's own domain (e.g. mitienda.com, also the one they used in DYPAI cloud) to an app. They are not technical: they do not know what DNS is. Say "your domain's settings" or "the records", give them exactly what to type, one step at a time.
1. Ask which app and which domain ("What is your domain? For example mitienda.com"). add_domain {app, domain}. It cleans what they type and also adds the www version, which redirects to the one they typed. It answers with the records and what the domain points to now (checks[].now, checks[].remove).
2. Ask "Where did you buy your domain?" and give them the menu for it (below). If they do not know: "Look in your email for the purchase receipt (search for 'dominio' or 'domain'), or type your domain at https://lookup.icann.org and look at 'Registrar'." If the domain's nameservers are at another company (often Cloudflare), the records are changed THERE.
3. Tell them the records, one per host: Type A, Name @ (the domain itself) and Type A, Name www, Value = the server IP (list_domains gives record.name and record.value). Tell them to DELETE, for the names @ and www only, any other A, AAAA or CNAME record (checks[].remove lists them; a CNAME to edge.dypai.app or custom.dypai.app is the old DYPAI cloud one). A www record that is a CNAME to @ or to the domain itself is fine: leave it. Do NOT add AAAA records. NEVER touch MX records or anything for email: only @ and www.
4. check_domain {app}. Say what it says in plain words: ok → "Done: your web now works at https://…" (give the link); waiting → "changes take from 5 minutes to a few hours; I will check again" (the server also checks by itself every few minutes); elsewhere → "it still points to X; it has to point to Y" (if from_dypai_cloud: "it still points to DYPAI cloud"); mixed → which old record to delete. If https_ready is false right after activating, the certificate takes up to a minute: check again.
5. To disconnect: remove_domain {app, domain} (ask first). The app keeps its <app>.<server domain> address.
Where to change the records, by provider:
- Hostinger: hPanel → Dominios → your domain → DNS / Nameservers (DNS zone). Add record: Type A, Name @, Points to = IP. Edit or delete the old A @ (parking). Help: https://www.hostinger.com/es/support/4468886-como-administrar-registros-a-en-hpanel/
- GoDaddy: Portafolio de dominios → your domain → DNS tab → «Agregar nuevo registro»: Type A, Name @, Value = IP, Save. GoDaddy usually has an A @ "Parked" record: edit it (pencil) instead. Help: https://www.godaddy.com/es/help/agregar-un-registro-a-19238
- IONOS (1&1): Menu → Dominios & SSL → gear icon of the domain → DNS → «Añadir registro»: Type A, Nombre de host @, Valor = IP, Guardar. Only one A per name: delete the old one. Help: https://www.ionos.es/ayuda/dominios/configurar-la-direccion-ip/conectar-el-dominio-con-una-direccion-ip-estatica/
- DonDominio: Área de cliente → your domain → Gestionar dominio → DNS / Zona DNS → add an A record @ = IP and www = IP. Help: https://dondominio.com/help/es/209/zona-dns/
- Arsys: Área de Cliente → the domain's Panel de Control → «Entradas DNS» → add A records @ and www = IP.
- Namecheap: Domain List → Manage → Advanced DNS → Host Records → «Add New Record»: A Record, Host @, Value = IP, save (green tick). Delete any URL Redirect record for @ or www. Help: https://www.namecheap.com/support/knowledgebase/article.aspx/319/2237/how-can-i-set-up-an-a-address-record-for-my-domain/
- Cloudflare: your domain → DNS → Records → «Add record»: Type A, Name @, IPv4 address = IP, and Proxy status GREY («DNS only»): the orange cloud breaks the certificate. Help: https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/
- Google Domains / Squarespace (Google Domains moved to Squarespace): Squarespace Domains → your domain → DNS → custom records: A @ = IP and A www = IP; delete the Squarespace default records for @ and www. Help: https://support.squarespace.com/hc/es/articles/360002101888
- OVHcloud: Web Cloud → Dominios y DNS → your domain → «Zona DNS» tab → «Crear un registro» → A → Subdominio empty (@) / www, Destino = IP → Agregar. Help: https://docs.ovhcloud.com/es/guides/web-cloud/domains/dns-zone-a-record-creation
- Other: in its control panel look for "DNS", "Zona DNS", "DNS records" or "Gestionar DNS"; the fields are always Type, Name/Host and Value/Points to.
The app's API stays at api.<app>.<server domain>: nothing to rebuild. "Sign in with Google" keeps working on the <app>.<server domain> address; from the own domain it is not supported yet.`;


const GUIDE: Record<string, string> = {
  apps: `See the apps: call list_apps. Tell the user each app's name and its web address (web). The api address is for the app's code, not for people.
New app: the user creates it in their panel (https://admin.<their domain> → «Mis apps» → «Crear app»), or on the server with ./dypai new-app <name>.`,
  move_from_cloud: `Move an app from DYPAI cloud to this server (DYPAI cloud is closing; this brings everything: users, who stay signed in, data, files, keys of services and the web).
1. Ask the person for their move code. If they do not have one: "In DYPAI, open your app, go to «Llévate tu app» and press «Preparar mi app». In a few minutes you will see a code that starts with dypai-move-. Copy it and paste it here." The code is like a password: do not repeat it back or write it anywhere.
2. import_from_cloud {code}. It takes from one to several minutes (big apps longer). If it answers state "running", call it again with the job it gives you.
3. When it is done: give them the web address, read them any warning in plain words (e.g. "the AI of DYPAI cloud does not exist here: we need your own key" → connect_service), and check the app (list_apps, test_endpoint on one endpoint).
Scheduled tasks and bots (Telegram) arrive OFF here: the cloud app still runs them, and on in both places every task would run twice. Tell them so in one sentence.
4. Their app is still live in the cloud while they try it here. Anything people do there from now on is NOT copied yet. When they are happy and ready to switch: ask them to press «Preparar mi app» again in DYPAI, run import_from_cloud with the NEW code (it updates the same app here, fast), and right after that point their domain to this server (the import prints the DNS records). Tell them to do this at a quiet moment: what people do in the cloud between the new code and the switch is lost. Right after the switch, ask them to turn off the scheduled tasks in DYPAI cloud, then switch them on here: set_schedules {app, on:true, all:true} (list_schedules shows them). What is switched on here stays on if they import again.
If the import report lists things "To fix in the app" (SQL that writes auth.* → use the admin users API; a missing sign-up role → a migration that creates it), fix them with the person (edit_endpoint).
If their web stays hosted elsewhere (Vercel, Netlify…): add_web_origin {app, origin}.
Errors: "does not recognise this code, or it has expired" → codes last 7 days and must be copied whole: ask for a new one. "another import is running" → wait and retry. "app named ... already exists" → import_from_cloud {code, app:'other-name'}.`,
  domain: DOMAIN_GUIDE,
  edit_endpoint: `Change what an app does (an "endpoint" is one action of the app: list products, save an order…):
1. pull {app} (if the folder already has files and you have nothing unpushed, pull with overwrite:true).
2. Read AGENTS.md in the folder, then edit dypai/endpoints/<name>.yaml (or add a new file).
3. push {app, message:"what changed, in a few words"}. If it does not compile nothing changes: read the errors, fix, push again.
4. test_endpoint {app, endpoint} to check the answer. Tell the user in one sentence what now works.
Table changes: a new dypai/migrations/NNNN_name.sql file (never execute_sql).`,
  web: `Change the web (what people see): edit index.html / src/ in the app folder (a Vite app), push, then deploy {app}. Give the user the web address to look at. If it looks wrong: deploy {app, rollback:true} puts the previous web back at once.`,
  connect_service: `Connect a service. Ask the user ONLY for the key, telling them in one sentence where to get it, then save it yourself. Never write keys in files and never repeat them back.
- OpenRouter (many AI models with one key): "Create a key at https://openrouter.ai/keys (sign in, Create Key, copy it)". Save: save_credential {type:'http_request', name:'openrouter', data:{token:'<key>'}}. Use: an http_request node, method POST, url https://openrouter.ai/api/v1/chat/completions, auth_type: credential, credential: openrouter, body_type: json, body_json {model:'openai/gpt-4o-mini', messages:[{role:'user', content:'\${input.question}'}]}; the reply is choices[0].message.content. Do NOT use the agent node (type: agent) with provider 'openrouter' (DYPAI Managed): it does not exist on a self-hosted server.
- OpenAI / Anthropic / Gemini directly: key from https://platform.openai.com/api-keys, https://console.anthropic.com/settings/keys or https://aistudio.google.com/apikey. save_credential {type:'openai'|'anthropic'|'gemini', name:'openai', data:{apiKey:'<key>'}}; in the AI node (type: agent): provider: openai, credential: openai, model: gpt-4o-mini.
- Resend (email from the app's code): "Create an API key at https://resend.com/api-keys". save_credential {type:'resend', name:'resend', data:{apiKey:'<key>'}}; the resend node uses credential: resend. (Sign-up/password emails of the server itself are set by the owner with ./dypai mail setup.)
- Stripe (payments): "In https://dashboard.stripe.com/apikeys copy the Secret key (sk_live_… or sk_test_… to try)". save_credential {type:'stripe', name:'stripe', data:{apiKey:'<key>'}}. Webhook signing secret (whsec_…): save_credential {type:'stripe_webhook', name:'stripe-webhook', data:{signingSecret:'<whsec>'}}.
- Sign in with Google for the app's users: call sign_in_status to get the google callback URL. Tell the user: "Go to https://console.cloud.google.com/apis/credentials, Create credentials → OAuth client ID → Web application, and in Authorized redirect URIs paste <callback URL>. Then send me the Client ID and the Client secret." Then set_sign_in {provider:'google', client_id, client_secret}.
- Any other service: credential_types lists what exists; if the service is not there, save its key with save_secret {name:'SERVICE_API_KEY'} and use \${secrets.SERVICE_API_KEY} in an http_request header.
Check: list_credentials shows the name (never the value). Then test_endpoint.`,
  undo: `Undo a change: versions {app} lists saved versions (newest first) with their messages. restore {app, version:n} brings that version back as a new version (data in the database is not rolled back). Then pull again so the folder matches. For the web only: deploy {app, rollback:true}.`,
  why_failing: `Why does something fail: logs {app} shows recent runs with errors. test_endpoint {app, endpoint, debug:true} shows what each step produced. Explain the cause to the user in one plain sentence, fix it, push, test again. "Credential not found" = save_credential with that name. "API Key not found" = the credential has no key.`,
  stuck: `If it still does not work:
1. Read logs {app} and test_endpoint with debug:true; fix what they say.
2. If a recent change broke it: restore the previous version (see undo).
3. If no tool answers (connection errors, 401): the server or the token changed. Ask the user to open their panel (https://admin.<their domain>) → «Conectar tu IA» and paste the block again (the connection is called dypai-box), or to run ./dypai status on the server.
Never guess silently: tell the user plainly what happened and what you will try next.`,
};
function howTo(topic?: string) {
  if (!topic) return { topics: Object.keys(GUIDE), hint: "how_to {topic}" };
  const t = GUIDE[String(topic).toLowerCase()];
  return t ? { topic, steps: t } : { error: `unknown topic ${topic}`, topics: Object.keys(GUIDE) };
}

function send(msg: unknown) { process.stdout.write(JSON.stringify(msg) + "\n"); }

async function handle(msg: any) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications
  try {
    if (method === "initialize") {
      return send({ jsonrpc: "2.0", id, result: {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "dypai-box", version: VERSION },
        instructions: INSTRUCTIONS,
      } });
    }
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    if (method === "tools/call") {
      const fn = ops[params?.name];
      if (!fn) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
      try {
        const token = params?._meta?.progressToken;
        const progress: Progress | undefined = token === undefined ? undefined
          : (step, total, message) => send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: step, total, message } });
        const result = await fn(params.arguments || {}, progress);
        return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } });
      } catch (e: any) {
        const detail = e?.data && typeof e.data === "object" ? `\n${JSON.stringify(e.data, null, 2)}` : "";
        return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `${e?.message || e}${detail}` }] } });
      }
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (e: any) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: e?.message || String(e) } });
  }
}

function serve() {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
      void handle(msg);
    }
  });
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

/** Everything on stdin (values never travel in argv: they would show in `ps` and shell history). */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Field values for credential-save / auth-set, from stdin, in one of three forms:
 *   {"apiKey": "..."}                         JSON object
 *   #fields-b64 + lines "field<TAB>base64"    what ./dypai's prompts send (any byte is safe)
 *   a bare value                              when the type has a single required secret field
 */
function parseFields(raw: string, single?: string): Record<string, string> {
  const text = raw.replace(/\r?\n$/, "");
  if (text.startsWith("#fields-b64")) {
    const out: Record<string, string> = {};
    for (const line of text.split("\n").slice(1)) {
      if (!line.trim()) continue;
      const [k, v = ""] = line.split("\t");
      out[k] = Buffer.from(v, "base64").toString("utf8");
    }
    return out;
  }
  if (text.trimStart().startsWith("{")) return JSON.parse(text);
  if (single && text) return { [single]: text };
  throw new Error("give the values on stdin as JSON, e.g. echo '{\"apiKey\":\"...\"}' | ...");
}

/** Credential/secret/sign-in commands of ./dypai (output for people, or tab-separated with --plain for the bash prompts). */
async function cliKeys(action: string, pos: string[], flags: Record<string, string | boolean>): Promise<boolean> {
  const app = pos[0];
  const plain = flags.plain === true;
  const show = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  switch (action) {
    case "credentials": {
      const r = await ops.list_credentials({ app });
      if (plain) { for (const c of r.credentials) console.log(`${c.name}\t${c.type}`); return true; }
      if (!r.credentials.length && !r.secrets.length) console.log("No credentials or secrets yet. Add one: ./dypai credentials add " + app);
      for (const c of r.credentials) console.log(`  credential  ${c.name}  (${c.type})`);
      for (const c of r.secrets) console.log(`  secret      ${c.name}`);
      for (const c of r.sign_in) console.log(`  sign-in     ${c.provider}  ${c.enabled ? "on" : "off"}`);
      return true;
    }
    case "credential-types": {
      const types = await api("GET", `/v1/apps/${checkApp(app)}/credentials/types`);
      const type = pos[1];
      if (!type) {
        for (const t of types) console.log(plain ? `${t.type}\t${t.name}${t.oauth2 ? " (needs browser sign-in: not supported yet)" : ""}` : `  ${t.type.padEnd(22)} ${t.name}`);
        return true;
      }
      const t = types.find((x: any) => x.type === type);
      if (!t) throw new Error(`unknown credential type '${type}' (./dypai credentials types ${app})`);
      if (plain) {
        for (const f of t.fields) console.log([f.name, f.required ? 1 : 0, f.secret ? 1 : 0, f.label, f.placeholder || "", (f.options || []).join("|")].join("\x1f"));
      } else show(t);
      return true;
    }
    case "credential-save": {
      const type = String(flags.type || "");
      const name = String(flags.name || type);
      if (!type) throw new Error("--type is required (./dypai credentials types <app>)");
      const types = await api("GET", `/v1/apps/${checkApp(app)}/credentials/types`);
      const def = types.find((x: any) => x.type === type);
      if (!def) throw new Error(`unknown credential type '${type}'`);
      const req = def.fields.filter((f: any) => f.required);
      const single = req.length === 1 && req[0].secret ? req[0].name : undefined;
      const r = await ops.save_credential({ app, name, type, data: parseFields(await readStdin(), single) });
      console.log(`ok: credential '${r.name}' (${r.type}) ${r.status}. Endpoints use it as  credential: ${r.name}`);
      return true;
    }
    case "credential-rm": {
      const r = await ops.delete_credential({ app, name: pos[1] });
      console.log(`ok: credential '${r.name}' deleted`);
      return true;
    }
    case "secrets": {
      const r = await api("GET", `/v1/apps/${checkApp(app)}/secrets`);
      if (!r.length) console.log("No secrets yet. Add one: ./dypai secret set " + app + " NAME");
      for (const c of r) console.log(`  ${c.name}`);
      return true;
    }
    case "secret-set": {
      const value = (await readStdin()).replace(/\r?\n$/, "");
      const r = await ops.save_secret({ app, name: pos[1], value });
      console.log(`ok: secret ${r.name} ${r.status}. Endpoints read it as \${secrets.${r.name}} (YAML) or ref.secret("${r.name}") (flows)`);
      return true;
    }
    case "secret-rm": {
      const r = await ops.delete_secret({ app, name: pos[1] });
      console.log(`ok: secret ${r.name} deleted`);
      return true;
    }
    case "auth-status": {
      const r = await ops.sign_in_status({ app });
      if (plain) { console.log(r.callback_urls[pos[1] || "google"]); return true; }
      show(r);
      return true;
    }
    case "auth-set": {
      const provider = pos[1];
      const off = flags.off === true;
      const fields = off ? {} : parseFields(await readStdin());
      const r = await ops.set_sign_in({ app, provider, client_id: fields.client_id, client_secret: fields.client_secret, enabled: !off });
      console.log(r.enabled ? `ok: sign in with ${r.provider} is ON for ${app} (live ${r.live})` : `ok: sign in with ${r.provider} is OFF for ${app}`);
      return true;
    }
  }
  return false;
}

/** ./dypai domain list|add|check|rm <app> [domain]: the same as the panel's «Tu dominio», for a terminal. */
async function cliDomain(action: string, pos: string[], flags: Record<string, string | boolean>): Promise<boolean> {
  if (!action.startsWith("domain-")) return false;
  const [app, domain] = pos;
  const sub = action.slice(7);
  if (!app || ((sub === "add" || sub === "rm") && !domain)) throw new Error("usage: ./dypai domain list|check <app> [domain] | add|rm <app> <domain> [--main www|apex] [--no-www]");
  if (flags.json === true) {
    const r = sub === "add" ? await ops.add_domain({ app, domain, main: flags.main, www: flags["no-www"] === true ? false : undefined })
      : sub === "check" ? await ops.check_domain({ app, domain }) : sub === "rm" ? await ops.remove_domain({ app, domain }) : await ops.list_domains({ app });
    console.log(JSON.stringify(r, null, 2));
    return true;
  }
  const mark = (st: string) => (st === "active" ? "[ok] activo   " : "[..] pendiente");
  const table = (r: any) => {
    if (!r.domains.length) { console.log(`La app ${app} no tiene dominio propio. Añade uno: ./dypai domain add ${app} mitienda.com`); return; }
    for (const d of r.domains) console.log(`  ${mark(d.status)}  ${d.url}${d.redirects_to ? `  (redirige a ${d.redirects_to})` : ""}`);
    const pending = r.domains.filter((d: any) => d.status !== "active");
    if (pending.length) {
      console.log("\nEn el panel donde compraste el dominio, crea estos registros:");
      console.log("  Tipo  Nombre  Valor");
      for (const d of pending) console.log(`  A     ${d.record.name.padEnd(6)}  ${d.record.value}      (${d.host})`);
      console.log("Borra otros registros A, AAAA o CNAME de esos mismos nombres. No toques los registros MX (el correo).");
    }
  };
  const checks = (r: any) => {
    for (const c of r.checks || []) {
      const icon = c.verdict === "ok" ? "[ok]" : c.verdict === "waiting" || c.verdict === "no_answer" ? "[..]" : "[!!]";
      console.log(`  ${icon} ${c.message}`);
      for (const x of c.remove || []) console.log(`       borra el registro ${x.type} de ${c.host} que apunta a ${x.value}`);
      if (c.https_ready === false) console.log("       el certificado HTTPS tarda hasta un minuto: vuelve a comprobarlo luego");
    }
    const live = r.domains.filter((d: any) => d.main && d.status === "active" && (r.checks || []).some((c: any) => c.host === d.host && c.verdict === "ok"));
    for (const d of live) console.log(`  Listo: tu web ya funciona en ${d.url}`);
    if (r.warning) console.log(`  ${r.warning}`);
  };
  if (sub === "list") table(await ops.list_domains({ app }));
  else if (sub === "add") {
    const r = await ops.add_domain({ app, domain, main: flags.main, www: flags["no-www"] === true ? false : undefined });
    console.log(`Añadido: ${r.added.join(" y ")} (principal: ${r.main}).`);
    checks(r); console.log(); table(r);
  } else if (sub === "check") { const r = await ops.check_domain({ app, domain }); checks(r); console.log(); table(r); }
  else if (sub === "rm") { const r = await ops.remove_domain({ app, domain }); console.log(`Quitado: ${r.removed.join(", ")}. ${r.note}`); }
  else throw new Error(`unknown: domain ${sub}`);
  return true;
}

/** ./dypai web-origin list|add|rm <app> [https://web]: a web of the app hosted elsewhere. */
async function cliOrigins(action: string, pos: string[], flags: Record<string, string | boolean>): Promise<boolean> {
  if (!action.startsWith("origin-")) return false;
  const sub = action.slice(7);
  const [app, origin] = pos;
  if (!app || (sub !== "list" && !origin)) throw new Error("usage: ./dypai web-origin list <app> | add <app> https://mi-web.com | rm <app> https://mi-web.com");
  const r = sub === "add" ? await ops.add_web_origin({ app, origin }) : sub === "rm" ? await ops.remove_web_origin({ app, origin }) : await ops.list_web_origins({ app });
  if (flags.json === true) { console.log(JSON.stringify(r, null, 2)); return true; }
  if (r.added) console.log(`ok: ${r.added} puede llamar a la API de ${app} con la sesión del visitante.`);
  if (r.removed) console.log(`ok: ${r.removed} ya no puede llamar a la API de ${app} con sesión.`);
  console.log(`Web en este servidor: ${r.web}`);
  if (!r.origins.length) console.log(`Ninguna web externa autorizada. Añade una: ./dypai web-origin add ${app} https://mi-web.com`);
  for (const o of r.origins) console.log(`  web externa autorizada: ${o}`);
  return true;
}

/** ./dypai schedules <app> [on|off <name>|--all]: what the app runs by itself (crons, bots). */
async function cliSchedules(action: string, pos: string[], flags: Record<string, string | boolean>): Promise<boolean> {
  if (action !== "schedules") return false;
  const [app, verb, name] = pos;
  if (!app || (verb && !["on", "off"].includes(verb)) || (verb && !name && flags.all !== true)) {
    throw new Error("usage: ./dypai schedules <app>  |  ./dypai schedules <app> on|off <name>  |  ./dypai schedules <app> on|off --all");
  }
  const r = verb ? await ops.set_schedules({ app, on: verb === "on", name, all: flags.all === true }) : await ops.list_schedules({ app });
  if (flags.json === true) { console.log(JSON.stringify(r, null, 2)); return true; }
  const mark = (on: boolean) => (on ? "[on] " : "[off]");
  if (!r.schedules.length && !r.bots.length) console.log(`La app ${app} no tiene tareas programadas ni bots.`);
  for (const x of r.schedules) console.log(`  ${mark(x.active)} tarea programada  ${x.endpoint}  (${x.cron} ${x.timezone})${x.last_run_at ? `  última vez: ${x.last_run_at}` : ""}`);
  for (const x of r.bots) console.log(`  ${mark(x.active)} bot de ${x.provider}  ${x.endpoint}${x.active ? "" : "  (sigue conectado a DYPAI cloud, si viene de allí)"}`);
  for (const e of r.errors || []) console.log(`  error: ${e}`);
  if (!verb && [...r.schedules, ...r.bots].some((x: any) => !x.active)) {
    console.log(`\nEncender (el día del cambio, tras apagarlas en DYPAI cloud): ./dypai schedules ${app} on --all   (una: ./dypai schedules ${app} on <nombre>)`);
  }
  if (r.errors?.length) process.exit(1);
  return true;
}

async function cli(argv: string[]) {
  const [action, ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "-m") flags.message = rest[++i];
    else if (a.startsWith("--")) {
      const k = a.slice(2);
      if (rest[i + 1] !== undefined && !rest[i + 1].startsWith("--")) flags[k] = rest[++i]; else flags[k] = true;
    } else pos.push(a);
  }
  const app = pos[0];
  try {
    if (await cliKeys(action, pos, flags)) return;
    if (await cliDomain(action, pos, flags)) return;
    if (await cliSchedules(action, pos, flags)) return;
    if (await cliOrigins(action, pos, flags)) return;
  } catch (e: any) {
    console.error(`error: ${e?.message || e}`);
    process.exit(1);
  }
  if (action === "import-cloud") {
    // The code comes from the environment (./dypai import-cloud) or stdin; never from argv.
    const code = (process.env.DYPAI_MOVE_CODE || (process.stdin.isTTY ? "" : await readStdin())).trim();
    try {
      const r = await importFromCloud({ code, app: flags.slug, domain: flags.domain, schedules_on: flags["schedules-on"] === true, wait_ms: 24 * 3600_000 }, (_s, _t, line) => console.log(line));
      if (r.state !== "done") { console.log(r.next); process.exit(3); }
    } catch (e: any) {
      console.error(`error: ${e?.message || e}`);
      process.exit(1);
    }
    return;
  }
  const args: Record<string, unknown> = { app, folder: flags.dir, ...flags };
  if (action === "restore") args.version = pos[1];
  if (action === "push" && flags["no-migrate"]) args.migrate = false;
  const name = action === "list" ? "list_apps" : action === "sql" ? "execute_sql" : action === "test" ? "test_endpoint" : action;
  if (!ops[name] || (name !== "list_apps" && !app)) {
    console.error("usage: dypai-mcp.ts list | pull|push|versions|migrate|deploy|logs <app> | restore <app> <n> [--dir folder] [-m message] [--overwrite] [--rollback]");
    process.exit(2);
  }
  if (name === "execute_sql") { args.query = pos[1]; args.confirm = flags.confirm === true; }
  if (name === "test_endpoint") { args.endpoint = pos[1]; if (typeof flags.body === "string") args.body = JSON.parse(flags.body); }
  try {
    console.log(JSON.stringify(await ops[name](args), null, 2));
  } catch (e: any) {
    console.error(`error: ${e?.message || e}`);
    if (e?.data && typeof e.data === "object") console.error(JSON.stringify(e.data, null, 2));
    process.exit(1);
  }
}

const argv = process.argv.slice(2);
if (!argv.length || argv[0] === "mcp") serve();
else await cli(argv);
