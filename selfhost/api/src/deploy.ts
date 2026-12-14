/**
 * deploy: build the web of the latest version (Vite) inside this container
 * and publish it where Caddy serves the app (apps/<slug>/dist). The previous
 * build is kept as dist.prev: `rollback` swaps them back instantly.
 */
import { cp, rename, rm, stat, readFile, mkdir, readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { env, publicUrl, HttpError, type App } from "./box";
import { appCacheDir, appUid, asUid, handTo, reapUid, untrustedEnv } from "./untrusted";

const APPS_DIR = env("APPS_DIR", "/srv/apps");
const BUILD_TIMEOUT_MS = Number(env("BUILD_TIMEOUT_MS", "600000"));
const ADMIN_LIB = env("SELFHOST_ADMIN_DIR", "/opt/dypai-api/selfhost-admin");
const exists = (p: string) => stat(p).then(() => true, () => false);

async function sh(uid: number, cmd: string[], cwd: string, extraEnv: Record<string, string>, log: string[]) {
  // The build runs the app's own code (vite config, npm scripts): as the
  // app's unprivileged uid with a minimal environment (see untrusted.ts).
  const p = Bun.spawn(asUid(uid, cmd), {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: untrustedEnv(extraEnv),
  });
  const timer = setTimeout(() => p.kill(), BUILD_TIMEOUT_MS);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  log.push(`$ ${cmd.join(" ")}`, ...(out + err).split("\n").filter(Boolean).slice(-40));
  if (code !== 0) throw new HttpError(422, `'${cmd.join(" ")}' failed (exit ${code})`, { log: log.slice(-60) });
}

export async function deploy(app: App, folder: string) {
  const root = (await exists(join(folder, "frontend/package.json"))) ? join(folder, "frontend") : folder;
  if (!(await exists(join(root, "package.json")))) {
    throw new HttpError(422, "this app has no web yet: add a Vite project (package.json with a \"build\" script) at the root of the folder, push, then deploy");
  }
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (!pkg?.scripts?.build) throw new HttpError(422, "package.json has no \"build\" script (for Vite: \"build\": \"vite build\")");

  const log: string[] = [];
  const vite = { VITE_DYPAI_URL: publicUrl(`api.${app.domain}`), VITE_PROJECT_ID: app.project_id };
  const uid = appUid(app.slug);
  await handTo(join(folder, ".."), uid);
  const cache = { BUN_INSTALL_CACHE_DIR: await appCacheDir(app.slug, uid) };
  try {
    await sh(uid, ["bun", "install"], root, cache, log);
    await sh(uid, ["bun", "run", "--bun", "build"], root, { ...cache, ...vite, NODE_ENV: "production" }, log);
  } finally {
    await reapUid(uid);
  }
  const dist = join(root, "dist");
  if (!(await exists(join(dist, "index.html")))) throw new HttpError(422, "the build did not produce dist/index.html", { log: log.slice(-60) });
  // Caddy serves this folder and follows links: a link could point at its
  // certificates' private keys or another app's files. Only plain files.
  const bad = await firstNonRegular(dist);
  if (bad) throw new HttpError(422, `the build output contains a link or special file (${bad.slice(dist.length + 1)}): refused`, { log: log.slice(-60) });

  const target = join(APPS_DIR, app.slug);
  await mkdir(target, { recursive: true });
  await rm(join(target, ".dist.new"), { recursive: true, force: true });
  await cp(dist, join(target, ".dist.new"), { recursive: true });
  // The source of an app that came from DYPAI cloud may still build the old
  // address of its files: the published web must show this server's.
  const urls: typeof import("../../admin/lib/cloud-urls") = await import(`${ADMIN_LIB}/lib/cloud-urls.ts`);
  const files = urls.publicFilesBase(publicUrl);
  if (files) {
    const n = urls.rewriteFolder(join(target, ".dist.new"), urls.moves(urls.CLOUD_FILE_HOSTS.map((h) => ({ from: h, to: files }))));
    if (n) log.push(`${n} file(s): https://static.dypai.es → ${files}`);
  }
  await rm(join(target, "dist.prev"), { recursive: true, force: true });
  if (await exists(join(target, "dist"))) await rename(join(target, "dist"), join(target, "dist.prev"));
  await rename(join(target, ".dist.new"), join(target, "dist"));
  return { url: publicUrl(app.domain), log: log.slice(-15) };
}

export async function rollback(app: App) {
  const target = join(APPS_DIR, app.slug);
  if (!(await exists(join(target, "dist.prev")))) throw new HttpError(409, "there is no previous web to go back to");
  await rm(join(target, ".dist.swap"), { recursive: true, force: true });
  if (await exists(join(target, "dist"))) await rename(join(target, "dist"), join(target, ".dist.swap"));
  await rename(join(target, "dist.prev"), join(target, "dist"));
  if (await exists(join(target, ".dist.swap"))) await rename(join(target, ".dist.swap"), join(target, "dist.prev"));
  return { url: publicUrl(app.domain), rolled_back: true };
}

async function firstNonRegular(dir: string): Promise<string | null> {
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    const st = await lstat(p);
    if (st.isDirectory()) {
      const inner = await firstNonRegular(p);
      if (inner) return inner;
    } else if (!st.isFile()) return p;
  }
  return null;
}
