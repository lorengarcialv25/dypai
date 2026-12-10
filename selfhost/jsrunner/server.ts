/**
 * DYPAI self-host — JavaScript runner (compose service `jsrunner`).
 *
 * The engine holds the box's secrets (PLATFORM_ENCRYPTION_KEY, the Postgres
 * superuser password, PROJECT_SQL_ROLE_SECRET). node:vm is not a security
 * boundary, so app JavaScript does not run there: the engine POSTs each
 * javascript_code execution here (JS_RUNNER_URL) and this service runs it in a
 * fresh process:
 *   - this container has none of those secrets, and sits on an internal
 *     network whose only other member is the engine (no internet, no Postgres,
 *     no Redis, no storage);
 *   - every execution is a new `bun child.ts`, as a uid derived from the
 *     project (so one app's code cannot read or signal another app's runs,
 *     nor this server, which keeps running as root only to switch uids);
 *   - killed at its timeout; whatever it left behind is killed when the
 *     project has no execution in flight.
 */
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 8790);
const SECRET = (process.env.JS_RUNNER_SECRET || "").trim();
const MAX_CONCURRENT = Number(process.env.JS_RUNNER_MAX_CONCURRENT || 8);
const MAX_BODY = 20 * 1024 * 1024;
const CHILD = "/app/selfhost-jsrunner/child.ts";
const UID_BASE = 40000;
const UID_SPAN = 20000;

if (SECRET.length < 32) {
  console.error("JS_RUNNER_SECRET missing or too short: run ./dypai up");
  process.exit(1);
}
const secretHash = crypto.createHash("sha256").update(SECRET).digest();
const authorized = (req: Request) =>
  crypto.timingSafeEqual(crypto.createHash("sha256").update(req.headers.get("x-dypai-runner") || "").digest(), secretHash);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Stable per-project uid (collisions only share a uid between two apps' runs). */
const uidFor = (projectId: string) =>
  UID_BASE + (crypto.createHash("sha256").update(projectId).digest().readUInt32BE(0) % UID_SPAN);

const asUid = (uid: number, cmd: string[]) => [
  "setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--inh-caps=-all", ...cmd,
];

const childEnv = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/tmp",
  NODE_ENV: "production",
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  LOG_LEVEL: "ERROR",
};

let running = 0;
const waiting: Array<() => void> = [];
const inFlight = new Map<number, number>();

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
  running++;
  try { return await fn(); } finally {
    running--;
    waiting.shift()?.();
  }
}

async function reap(uid: number) {
  // `kill -9 -1` as that uid: every process it can signal, i.e. its own.
  const p = Bun.spawn(asUid(uid, ["sh", "-c", "kill -9 -1"]), { env: childEnv, stdout: "ignore", stderr: "ignore" });
  await p.exited.catch(() => {});
}

async function run(body: any): Promise<Response> {
  const projectId = String(body?.project_id || "");
  if (!UUID.test(projectId)) return Response.json({ ok: false, error: "bad project_id" }, { status: 400 });
  const timeoutMs = Math.min(Math.max(Number(body.timeout_ms) || 5000, 100), 60_000);
  const uid = uidFor(projectId);
  inFlight.set(uid, (inFlight.get(uid) || 0) + 1);
  try {
    const p = Bun.spawn(asUid(uid, ["bun", CHILD]), {
      cwd: "/tmp",
      env: childEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    p.stdin.write(JSON.stringify(body));
    p.stdin.end();
    let timedOut = false;
    // Startup (~100 ms) + the code's own budget (vm timeout covers sync code; this covers awaits).
    const timer = setTimeout(() => { timedOut = true; p.kill(9); }, timeoutMs + 3000);
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(timer);
    if (timedOut) return Response.json({ ok: false, error: `Execution timed out after ${timeoutMs}ms.` });
    const last = out.trim().split("\n").pop() || "";
    try {
      const parsed = JSON.parse(last);
      if (parsed && typeof parsed === "object" && "ok" in parsed) return Response.json(parsed);
    } catch {}
    return Response.json({ ok: false, error: `JavaScript runner: execution failed ${err.trim().slice(-300)}` });
  } finally {
    const left = (inFlight.get(uid) || 1) - 1;
    if (left <= 0) { inFlight.delete(uid); void reap(uid); } else inFlight.set(uid, left);
  }
}

const server = Bun.serve({
  port: PORT,
  maxRequestBodySize: MAX_BODY,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname !== "/run" || req.method !== "POST") return new Response("not found", { status: 404 });
    if (!authorized(req)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    const body = await req.json().catch(() => null);
    if (!body) return Response.json({ ok: false, error: "bad body" }, { status: 400 });
    return slot(() => run(body));
  },
});
console.log(`dypai jsrunner on :${server.port}`);
