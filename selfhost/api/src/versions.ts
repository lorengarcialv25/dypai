/**
 * Versions: every push stores the whole app folder (tar.gz) in the private
 * bucket and a row in dypai_registry.selfhost_versions. pull = the latest one;
 * restore n = push of version n as a new version.
 */
import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { registry, s3, VERSIONS_BUCKET, HttpError, type App } from "./box";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 300 * 1024 * 1024;
const MAX_FILES = 20_000;
/** Never part of an app version: build output, dependencies, secrets, VCS. */
export const EXCLUDES = ["node_modules", "dist", ".git", ".env", ".env.*", ".DS_Store", "._*", "*.log", ".vite", ".dypai-box"];

export async function ensureVersionsTable() {
  await registry`
    CREATE TABLE IF NOT EXISTS selfhost_versions (
      app         TEXT NOT NULL REFERENCES selfhost_apps(slug) ON DELETE CASCADE,
      n           INTEGER NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      message     TEXT NOT NULL DEFAULT '',
      size_bytes  BIGINT NOT NULL,
      endpoints   INTEGER NOT NULL DEFAULT 0,
      storage_key TEXT NOT NULL,
      PRIMARY KEY (app, n)
    )`;
}

async function run(cmd: string[], opts: { cwd?: string } = {}): Promise<Buffer> {
  const p = Bun.spawn(cmd, { cwd: opts.cwd, stdout: "pipe", stderr: "pipe" });
  const [out, errText, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} failed: ${errText.trim().slice(0, 500)}`);
  return Buffer.from(out);
}

export async function tarDir(dir: string): Promise<Buffer> {
  return run(["tar", "-czf", "-", ...EXCLUDES.map((e) => `--exclude=${e}`), "-C", dir, "."]);
}

/**
 * Unpack an uploaded tar.gz into a fresh temp dir. Listed first and refused
 * unless it only has plain files and folders (no links, devices, absolute or
 * `..` paths) within the size limits.
 */
export async function untarToTemp(tgz: Buffer): Promise<string> {
  if (tgz.length > MAX_UPLOAD_BYTES) throw new HttpError(413, `upload larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB (node_modules and dist are excluded automatically)`);
  const work = await mkdtemp(join(tmpdir(), "dypai-up-"));
  const file = join(work, "in.tar.gz");
  await writeFile(file, tgz);
  const listing = (await run(["tar", "-tzvf", file]).catch(() => { throw new HttpError(400, "not a valid tar.gz"); })).toString("utf8");
  let total = 0;
  let count = 0;
  for (const line of listing.split("\n")) {
    if (!line.trim()) continue;
    const type = line[0];
    const parts = line.trim().split(/\s+/);
    const name = parts.slice(5).join(" ");
    if (type !== "-" && type !== "d") throw new HttpError(400, `only files and folders are allowed (found '${name}')`);
    if (name.startsWith("/") || name.split("/").includes("..")) throw new HttpError(400, `unsafe path '${name}'`);
    total += Number(parts[2]) || 0;
    if (++count > MAX_FILES) throw new HttpError(413, `more than ${MAX_FILES} files`);
  }
  if (total > MAX_UNPACKED_BYTES) throw new HttpError(413, `unpacked size over ${MAX_UNPACKED_BYTES / 1024 / 1024} MB`);
  const dir = join(work, "app");
  await run(["mkdir", "-p", dir]);
  await run(["tar", "-xzf", file, "-C", dir, "--no-same-owner", "--no-same-permissions", ...EXCLUDES.map((e) => `--exclude=${e}`)]);
  await rm(file);
  return dir;
}

export const cleanupTemp = (dir: string) => rm(join(dir, ".."), { recursive: true, force: true });

export async function saveVersion(app: App, tgz: Buffer, message: string, endpoints: number) {
  const key = `_dypai-versions/${app.project_id}/${crypto.randomUUID()}.tar.gz`;
  await s3.send(new PutObjectCommand({ Bucket: VERSIONS_BUCKET(), Key: key, Body: tgz, ContentType: "application/gzip" }));
  const [row] = await registry`
    INSERT INTO selfhost_versions (app, n, message, size_bytes, endpoints, storage_key)
    SELECT ${app.slug}, COALESCE(MAX(n), 0) + 1, ${message.slice(0, 500)}, ${tgz.length}, ${endpoints}, ${key}
    FROM selfhost_versions WHERE app = ${app.slug}
    RETURNING n, created_at`;
  return { n: row.n as number, created_at: row.created_at, size_bytes: tgz.length };
}

export async function listVersions(slug: string) {
  return registry`
    SELECT n, created_at, message, size_bytes, endpoints FROM selfhost_versions
    WHERE app = ${slug} ORDER BY n DESC LIMIT 200`;
}

/** tar.gz of version n (latest when n is undefined), or null if the app has none. */
export async function loadVersion(slug: string, n?: number): Promise<{ n: number; tgz: Buffer } | null> {
  const [row] = n === undefined
    ? await registry`SELECT n, storage_key FROM selfhost_versions WHERE app = ${slug} ORDER BY n DESC LIMIT 1`
    : await registry`SELECT n, storage_key FROM selfhost_versions WHERE app = ${slug} AND n = ${n}`;
  if (!row) {
    if (n !== undefined) throw new HttpError(404, `version ${n} does not exist (see versions)`);
    return null;
  }
  const obj = await s3.send(new GetObjectCommand({ Bucket: VERSIONS_BUCKET(), Key: row.storage_key }));
  return { n: row.n, tgz: Buffer.from(await obj.Body!.transformToByteArray()) };
}
