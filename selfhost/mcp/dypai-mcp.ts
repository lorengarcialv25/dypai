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
  how_to: async (a: any) => howTo(a.topic),
} as Record<string, (a: any) => Promise<any>>;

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
  tool("how_to", "Step-by-step recipes for this server: apps, edit_endpoint, web, connect_service (openrouter, openai, resend, stripe, google sign-in), undo, why_failing, stuck. Read the relevant one before doing something new. Without topic: the list.",
    { topic: { type: "string" } }),
];

const INSTRUCTIONS = `Tools to build and run apps on the user's own DYPAI server. The user is usually NOT technical: talk in their language, in plain everyday words (no jargon: say "your app's address", not "endpoint URL"), and never ask them to run commands or open files. You do the work; ask them only for decisions and for keys they must create themselves (explain in one sentence where to get each one).
Workflow: list_apps → pull → read AGENTS.md in the folder → edit files → push → test_endpoint → deploy (only if the web changed). Every push is a saved version: versions/restore undo a change. logs explains failures.
Keys of services (AI, email, payments, Google sign-in): save_credential / save_secret / set_sign_in with the key the user pastes; values can never be read back. Before something new, read how_to (topics: apps, edit_endpoint, web, connect_service, undo, why_failing, stuck).`;

// ─── Recipes (how_to) ────────────────────────────────────────────────────────

const GUIDE: Record<string, string> = {
  apps: `See the apps: call list_apps. Tell the user each app's name and its web address (web). The api address is for the app's code, not for people.
New app: the user creates it on the server with ./dypai new-app <name> (the only command they may need; offer to explain it in one line).`,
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
3. If no tool answers (connection errors, 401): the server or the token changed. Ask the user to run ./dypai status on the server, and ./dypai token if the address or token changed (then update the MCP config).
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
        serverInfo: { name: "dypai-selfhost", version: VERSION },
        instructions: INSTRUCTIONS,
      } });
    }
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    if (method === "tools/call") {
      const fn = ops[params?.name];
      if (!fn) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
      try {
        const result = await fn(params.arguments || {});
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
  } catch (e: any) {
    console.error(`error: ${e?.message || e}`);
    process.exit(1);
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
