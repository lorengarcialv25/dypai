/**
 * Running the app's own code from the admin API: the flow compiler imports
 * `dypai/flows/*.flow.ts` (executes it) and `deploy` runs `bun install` +
 * the app's build script (vite config, npm lifecycle scripts).
 *
 * This process holds DYPAI_ADMIN_TOKEN, PLATFORM_ENCRYPTION_KEY and the
 * Postgres superuser password, and runs as root: a child with the same uid can
 * read them from /proc/1/environ even with a clean environment. So app code
 * runs through setpriv as a per-app unprivileged uid, with a minimal
 * environment, in a folder handed to that uid; whatever it leaves running is
 * killed afterwards. The uid cannot read this process, its files under /proc,
 * or another app's build folder and cache.
 */
import crypto from "node:crypto";
import { chown, mkdir, readdir, lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CompileResult } from "./compile";

const UID_BASE = 20000;
const UID_SPAN = 20000;

export function appUid(slug: string): number {
  return UID_BASE + (crypto.createHash("sha256").update(`app:${slug}`).digest().readUInt32BE(0) % UID_SPAN);
}

export const asUid = (uid: number, cmd: string[]) => [
  "setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--inh-caps=-all", ...cmd,
];

export function untrustedEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", CI: "1", ...extra };
}

/** chown -R without following links (lchown semantics via lstat). */
export async function handTo(path: string, uid: number): Promise<void> {
  const st = await lstat(path);
  if (st.isSymbolicLink()) return;
  await chown(path, uid, uid);
  if (st.isDirectory()) {
    for (const name of await readdir(path)) await handTo(join(path, name), uid);
  }
}

/** A cache folder only this app's uid can use (a shared cache could be poisoned by another app's build). */
export async function appCacheDir(slug: string, uid: number): Promise<string> {
  const dir = join("/cache/bun", slug);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await handTo(dir, uid);
  return dir;
}

/** Kill every process the uid still has (daemons the app's code may have started). */
export async function reapUid(uid: number): Promise<void> {
  const p = Bun.spawn(asUid(uid, ["sh", "-c", "kill -9 -1"]), { env: untrustedEnv(), stdout: "ignore", stderr: "ignore" });
  await p.exited.catch(() => {});
}

const COMPILE_TIMEOUT_MS = Number(process.env.COMPILE_TIMEOUT_MS || 300_000);

/** compileFolder(dir) as the app's uid (compile-child.ts). */
export async function compileAsApp(slug: string, dir: string, creds: Record<string, string>): Promise<CompileResult> {
  const uid = appUid(slug);
  const work = join(dir, "..");
  const out = join(work, "compile-result.json");
  await rm(out, { force: true });
  await handTo(work, uid);
  const p = Bun.spawn(asUid(uid, ["bun", join(import.meta.dir, "compile-child.ts"), dir, out]), {
    cwd: dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: untrustedEnv({ DYPAI_FLOW_WORKER_POOL_SIZE: process.env.DYPAI_FLOW_WORKER_POOL_SIZE || "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }),
  });
  p.stdin.write(JSON.stringify(creds));
  p.stdin.end();
  const timer = setTimeout(() => p.kill(9), COMPILE_TIMEOUT_MS);
  const [, errText, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  await reapUid(uid);
  // The folder is read again as root (migrations, the saved version): the
  // compiler run must not have left links there (e.g. to /proc/1/environ).
  const link = await firstLink(dir);
  if (link) return { ok: false, rows: [], diagnostics: [{ severity: "error", message: `compiling left a link in the folder (${link.slice(dir.length + 1)}): refused` }] };
  const outStat = await lstat(out).catch(() => null);
  const raw = outStat?.isFile() ? await readFile(out, "utf8").catch(() => "") : "";
  await rm(out, { force: true });
  let result: CompileResult | null = null;
  try { result = JSON.parse(raw); } catch {}
  if (code !== 0 || !result || !Array.isArray(result.rows) || !Array.isArray(result.diagnostics)) {
    return { ok: false, rows: [], diagnostics: [{ severity: "error", message: `the compiler did not finish (exit ${code}): ${errText.trim().slice(-400)}` }] };
  }
  return result;
}

export async function firstLink(dir: string): Promise<string | null> {
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    const st = await lstat(p);
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) return p;
    if (st.isDirectory()) {
      const inner = await firstLink(p);
      if (inner) return inner;
    }
  }
  return null;
}
