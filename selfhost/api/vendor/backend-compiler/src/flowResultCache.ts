/**
 * In-memory, content-addressed cache for flow compile RESULTS.
 *
 * Replaces the previous on-disk `.flow-compile-cache` which (a) keyed on the
 * per-request random temp path so it NEVER hit, only grew unbounded, and (b)
 * wrote every tenant's source in plaintext to a shared dir.
 *
 * Key = sha256(TOOLCHAIN_TAG \0 adaptFlag \0 catalogHash \0 normalizedSource).
 * Because the key is pure content + toolchain, identical .flow.ts across
 * requests/tenants reuse the compiled result without re-importing user code.
 * The cache is per-process (pod-bounded), so it is also tenant-bounded by the
 * pod lifetime and is wiped on every deploy.
 *
 * Values are deep-copied on both set() and get() (JSON clone — see jsonClone;
 * structuredClone rejects the IR's ref builder methods): callers mutate the
 * returned WorkflowIR downstream (e.g. enrichWorkflowCodeMetadata), so the
 * stored copy must never alias what a caller holds.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { CompileFlowResult } from "./flowCompileCore";
import { BACKEND_COMPILER_VERSION } from "./version";

// Bump when the cache value SHAPE or keying scheme changes (forces a cold cache
// even within the same compiler/dep versions).
// v2: identity may be a multi-file closure (entry + dypai/flows/_shared deps).
const CACHE_SCHEMA_VERSION = 2;

function depVersion(pkg: string): string {
  try {
    const require = createRequire(import.meta.url);
    const meta = require(`${pkg}/package.json`) as { version?: string };
    return meta.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Identifies the exact compiler + dependency toolchain. Folded into every key
 * so a compiler or @dypai-ai/* upgrade can never serve a stale compiled result.
 * (The in-memory cache also empties on pod restart, but this makes it correct
 * even if the cache were ever persisted.)
 */
const TOOLCHAIN_TAG = [
  BACKEND_COMPILER_VERSION,
  `flow@${depVersion("@dypai-ai/flow")}`,
  `wfc@${depVersion("@dypai-ai/workflow-core")}`,
  `schema${CACHE_SCHEMA_VERSION}`,
].join("|");

/** CRLF→LF, strip trailing whitespace per line, single trailing newline. Conservative: no comment/semantic stripping. */
export function normalizeFlowSource(source: string): string {
  return source
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n+$/g, "")
    + "\n";
}

export function flowCacheKey(
  normalizedSource: string,
  opts: { adapt: boolean; catalogHash: string | null; diagFile?: string },
): string {
  // diagFile is included so a cached result's diagnostics/source path always
  // match the file it was compiled for. Re-deploys and shared templates use the
  // same conventional path (dypai/flows/<name>.flow.ts), so cross-request and
  // cross-tenant dedup is preserved; only byte-identical content at DIFFERENT
  // paths (a degenerate duplicate-endpoint case) misses, which is correct.
  return createHash("sha256")
    .update(TOOLCHAIN_TAG)
    .update("\0")
    .update(opts.adapt ? "adapt" : "noadapt")
    .update("\0")
    .update(opts.catalogHash ?? "no-catalog")
    .update("\0")
    .update(opts.diagFile ?? "")
    .update("\0")
    .update(normalizedSource)
    .digest("hex");
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * Deep copy via JSON — NOT structuredClone. The compiled WorkflowIR embeds
 * `ref` builder objects with methods (.toRef/.eq/.ne/…) which structuredClone
 * rejects (DataCloneError). The whole pipeline downstream serializes the IR to
 * JSON anyway (hashWorkflow / push payloads), so dropping those non-data methods
 * is the correct fidelity — and irToWorkflowCodeV2 produces identical output
 * from the JSON-cleaned IR (verified by the template snapshot tests).
 */
function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type Entry = { value: CompileFlowResult; bytes: number };

const MAX_ENTRIES = envInt("DYPAI_FLOW_CACHE_MAX", 500);
const MAX_BYTES = envInt("DYPAI_FLOW_CACHE_MAX_BYTES", 64 * 1024 * 1024);

// Insertion-ordered Map = LRU: delete+set on access moves to the end; evict from
// the front (oldest) when over a bound.
const store = new Map<string, Entry>();
let totalBytes = 0;
const stats = { hits: 0, misses: 0, evictions: 0 };

function approxBytes(value: CompileFlowResult): number {
  // Cheap size estimate; exact byte accounting isn't needed, only bounding.
  try {
    return JSON.stringify(value).length * 2; // UTF-16 worst case
  } catch {
    return 4096;
  }
}

function evictWhileOver(): void {
  while ((store.size > MAX_ENTRIES || totalBytes > MAX_BYTES) && store.size > 0) {
    const oldest = store.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const entry = store.get(oldest);
    if (entry) totalBytes -= entry.bytes;
    store.delete(oldest);
    stats.evictions += 1;
  }
}

export function getCachedFlowResult(key: string): CompileFlowResult | undefined {
  const entry = store.get(key);
  if (!entry) {
    stats.misses += 1;
    return undefined;
  }
  // LRU touch.
  store.delete(key);
  store.set(key, entry);
  stats.hits += 1;
  return jsonClone(entry.value);
}

export function setCachedFlowResult(key: string, value: CompileFlowResult): void {
  const stored = jsonClone(value);
  const bytes = approxBytes(stored);
  const existing = store.get(key);
  if (existing) {
    totalBytes -= existing.bytes;
    store.delete(key);
  }
  store.set(key, { value: stored, bytes });
  totalBytes += bytes;
  evictWhileOver();
}

export function flowCacheStats(): { hits: number; misses: number; evictions: number; size: number; bytes: number } {
  return { ...stats, size: store.size, bytes: totalBytes };
}

/** Test-only: clear the cache and stats. */
export function __resetFlowCache(): void {
  store.clear();
  totalBytes = 0;
  stats.hits = 0;
  stats.misses = 0;
  stats.evictions = 0;
}
