import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { SnapshotFile } from "./types";

// Dytrainer backends have 300+ Flow files. 5 MiB dropped flows after the HTTP
// body was accepted; 25 MiB matches the builder-api client cap.
export const DEFAULT_MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;
// Single-flow shared-module closure/bundle. Keep this tighter than the tree cap.
export const DEFAULT_MAX_SHARED_GRAPH_BYTES = 5 * 1024 * 1024;
// JSON envelope overhead on top of DEFAULT_MAX_SNAPSHOT_BYTES. Still far below
// the 2Gi pod / historical 128 MiB Bun default that this cap was added to stop.
export const MAX_HTTP_BODY_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const SCHEMA_SQL_MAX_BYTES = 2 * 1024 * 1024;
// Discovery JSON is data, not executable source. The current indented
// capability catalog already exceeds 2 MB; retain the aggregate/body caps.
export const CATALOG_JSON_MAX_BYTES = 5 * 1024 * 1024;

const DENY_PREFIXES = [
  "node_modules/",
  "src/",
  "public/",
  ".git/",
  ".env",
  "dypai/types/",
  "dypai/compiled/",
];

const DENY_SUFFIXES = [
  ".env",
  ".pem",
  ".key",
  ".p12",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".zip",
  ".tar",
  ".gz",
  ".wasm",
  ".pdf",
];

function isFlowPath(path: string): boolean {
  return path.startsWith("dypai/flows/")
    && !path.startsWith("dypai/flows/_shared/")
    && /\.flow\.ts$/i.test(path);
}

/** Compile-time helpers shared by Flow entrypoints (not themselves endpoints). */
function isSharedFlowModulePath(path: string): boolean {
  return path.startsWith("dypai/flows/_shared/")
    && /\.ts$/i.test(path)
    && !/\.flow\.ts$/i.test(path)
    && !/\.automation\.ts$/i.test(path);
}

function isAutomationPath(path: string): boolean {
  return path.startsWith("dypai/automations/") && /\.automation\.ts$/i.test(path);
}

function isEndpointYaml(path: string): boolean {
  return path.startsWith("dypai/endpoints/") && /\.(ya?ml)$/i.test(path);
}

function isAllowedCatalog(path: string): boolean {
  return [
    "dypai/capability-catalog.json",
    "dypai/capability-brief.md",
    "dypai/node-catalog.json",
    "dypai/compute.json",
  ].includes(path);
}

export function normalizeSnapshotPath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed || trimmed.startsWith("/")) return null;
  if (trimmed.includes("\0")) return null;

  const segments = trimmed.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;

  const normalized = segments.join("/");
  const lower = normalized.toLowerCase();

  for (const prefix of DENY_PREFIXES) {
    if (lower.startsWith(prefix) || lower === prefix.replace(/\/$/, "")) return null;
  }
  for (const suffix of DENY_SUFFIXES) {
    if (lower.endsWith(suffix)) return null;
  }

  if (isFlowPath(normalized)) return normalized;
  if (isSharedFlowModulePath(normalized)) return normalized;
  if (isAutomationPath(normalized)) return normalized;
  if (isEndpointYaml(normalized)) return normalized;
  if (normalized === "dypai/realtime.yaml") return normalized;
  if (normalized === "dypai/schema.sql") return normalized;
  if (isAllowedCatalog(normalized)) return normalized;
  if (normalized === "dypai.config.yaml") return normalized;

  return null;
}

export function isAllowlistedSnapshotPath(path: string): boolean {
  return normalizeSnapshotPath(path) !== null;
}

export type SnapshotFilterOptions = {
  maxSnapshotBytes?: number;
  maxFileBytes?: number;
  schemaSqlMaxBytes?: number;
  catalogJsonMaxBytes?: number;
};

export type SnapshotFilterResult = {
  ok: boolean;
  files: SnapshotFile[];
  rejected: Array<{ path: string; reason: string }>;
  totalBytes: number;
  error?: string;
};

export function filterSnapshotFiles(
  files: SnapshotFile[],
  options: SnapshotFilterOptions = {},
): SnapshotFilterResult {
  const maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const schemaSqlMaxBytes = options.schemaSqlMaxBytes ?? SCHEMA_SQL_MAX_BYTES;
  const catalogJsonMaxBytes = options.catalogJsonMaxBytes ?? CATALOG_JSON_MAX_BYTES;

  const accepted = new Map<string, SnapshotFile>();
  const rejected: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;

  for (const file of files) {
    const rawPath = typeof file?.path === "string" ? file.path : "";
    const content = typeof file?.content === "string" ? file.content : null;
    const normalized = normalizeSnapshotPath(rawPath);

    if (!normalized) {
      rejected.push({ path: rawPath || "(missing path)", reason: "path_not_allowlisted" });
      continue;
    }
    if (content === null) {
      rejected.push({ path: normalized, reason: "content_must_be_string" });
      continue;
    }

    const bytes = Buffer.byteLength(content, "utf8");
    const isCatalogJson = normalized === "dypai/capability-catalog.json" || normalized === "dypai/node-catalog.json";
    const limit = normalized === "dypai/schema.sql" ? schemaSqlMaxBytes : isCatalogJson ? catalogJsonMaxBytes : maxFileBytes;
    if (bytes > limit) {
      rejected.push({ path: normalized, reason: `file_too_large:${bytes}>${limit}` });
      continue;
    }
    if (totalBytes + bytes > maxSnapshotBytes) {
      rejected.push({ path: normalized, reason: "snapshot_size_limit_exceeded" });
      continue;
    }

    accepted.set(normalized, { path: normalized, content });
    totalBytes += bytes;
  }

  if (accepted.size === 0) {
    return {
      ok: false,
      files: [],
      rejected,
      totalBytes,
      error: "snapshot has no allowlisted backend files",
    };
  }

  return {
    ok: true,
    files: [...accepted.values()].sort((a, b) => a.path.localeCompare(b.path)),
    rejected,
    totalBytes,
  };
}

export async function materializeSnapshotToTempDir(files: SnapshotFile[]): Promise<{
  projectRoot: string;
  cleanup: () => Promise<void>;
}> {
  const filtered = filterSnapshotFiles(files);
  if (!filtered.ok) {
    throw new Error(filtered.error || "snapshot filter failed");
  }

  const projectRoot = await mkdtemp(join(tmpdir(), "dypai-backend-compiler-"));
  for (const file of filtered.files) {
    const fullPath = join(projectRoot, file.path);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, file.content, "utf8");
  }

  return {
    projectRoot,
    cleanup: async () => {
      await rm(projectRoot, { recursive: true, force: true });
    },
  };
}

export async function withMaterializedSnapshot<T>(
  files: SnapshotFile[],
  fn: (projectRoot: string) => Promise<T>,
): Promise<T> {
  const { projectRoot, cleanup } = await materializeSnapshotToTempDir(files);
  try {
    return await fn(projectRoot);
  } finally {
    await cleanup();
  }
}
