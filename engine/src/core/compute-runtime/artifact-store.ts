import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ComputeArtifact } from "./contracts";
import {
  computeArtifactObjectKey,
  decodeComputeArtifactBundle,
  encodeComputeArtifactBundle,
} from "./artifact-bundle";

export interface ComputeArtifactPutResult {
  artifactHash: string;
  bundleHash: string;
  created: boolean;
}

export interface ComputeArtifactStore {
  get(artifactHash: string): Promise<ComputeArtifact | null>;
  put(artifact: ComputeArtifact): Promise<ComputeArtifactPutResult>;
}

export interface ArtifactCacheMetrics {
  hits: number;
  misses: number;
  writes: number;
  corruptions: number;
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

export class FileSystemComputeArtifactCache implements ComputeArtifactStore {
  readonly metrics: ArtifactCacheMetrics = { hits: 0, misses: 0, writes: 0, corruptions: 0 };

  constructor(private readonly root: string) {
    if (!root) throw new Error("Artifact cache root cannot be empty");
  }

  pathFor(artifactHash: string): string {
    return join(this.root, computeArtifactObjectKey(artifactHash));
  }

  async get(artifactHash: string): Promise<ComputeArtifact | null> {
    const path = this.pathFor(artifactHash);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      this.metrics.misses += 1;
      return null;
    }

    try {
      const artifact = decodeComputeArtifactBundle(bytes, artifactHash);
      this.metrics.hits += 1;
      return artifact;
    } catch {
      this.metrics.corruptions += 1;
      this.metrics.misses += 1;
      await unlink(path).catch(() => undefined);
      return null;
    }
  }

  async put(artifact: ComputeArtifact): Promise<ComputeArtifactPutResult> {
    const bundle = encodeComputeArtifactBundle(artifact);
    const path = this.pathFor(bundle.artifactHash);
    const current = await this.get(bundle.artifactHash);
    if (current) return { artifactHash: bundle.artifactHash, bundleHash: bundle.bundleHash, created: false };

    await mkdir(dirname(path), { recursive: true, mode: 0o750 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bundle.bytes, { flag: "wx", mode: 0o440 });
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    this.metrics.writes += 1;
    return { artifactHash: bundle.artifactHash, bundleHash: bundle.bundleHash, created: true };
  }
}

interface MemoryEntry {
  artifact: ComputeArtifact;
  bytes: number;
}

export class MemoryComputeArtifactCache implements ComputeArtifactStore {
  readonly metrics: ArtifactCacheMetrics = { hits: 0, misses: 0, writes: 0, corruptions: 0 };
  private readonly entries = new Map<string, MemoryEntry>();
  private totalBytes = 0;

  constructor(private readonly maxBytes = 64 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Memory cache maxBytes must be positive");
  }

  async get(artifactHash: string): Promise<ComputeArtifact | null> {
    computeArtifactObjectKey(artifactHash);
    const entry = this.entries.get(artifactHash);
    if (!entry) {
      this.metrics.misses += 1;
      return null;
    }
    this.entries.delete(artifactHash);
    this.entries.set(artifactHash, entry);
    this.metrics.hits += 1;
    return entry.artifact;
  }

  async put(artifact: ComputeArtifact): Promise<ComputeArtifactPutResult> {
    const bundle = encodeComputeArtifactBundle(artifact);
    const previous = this.entries.get(bundle.artifactHash);
    if (previous) this.totalBytes -= previous.bytes;
    this.entries.delete(bundle.artifactHash);
    this.entries.set(bundle.artifactHash, { artifact, bytes: bundle.bytes.byteLength });
    this.totalBytes += bundle.bytes.byteLength;
    while (this.totalBytes > this.maxBytes && this.entries.size > 1) {
      const oldest = this.entries.entries().next().value as [string, MemoryEntry] | undefined;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.totalBytes -= oldest[1].bytes;
    }
    this.metrics.writes += 1;
    return { artifactHash: bundle.artifactHash, bundleHash: bundle.bundleHash, created: !previous };
  }
}

/** L0/L1 caches plus one durable origin. Concurrent cold misses are coalesced. */
export class TieredComputeArtifactStore implements ComputeArtifactStore {
  private readonly inflight = new Map<string, Promise<ComputeArtifact | null>>();

  constructor(
    private readonly caches: readonly ComputeArtifactStore[],
    private readonly durable: ComputeArtifactStore,
  ) {}

  async get(artifactHash: string): Promise<ComputeArtifact | null> {
    for (let index = 0; index < this.caches.length; index += 1) {
      const artifact = await this.caches[index]!.get(artifactHash);
      if (!artifact) continue;
      await Promise.all(this.caches.slice(0, index).map((cache) => cache.put(artifact)));
      return artifact;
    }

    const pending = this.inflight.get(artifactHash);
    if (pending) return pending;
    const load = this.loadDurable(artifactHash);
    this.inflight.set(artifactHash, load);
    try {
      return await load;
    } finally {
      if (this.inflight.get(artifactHash) === load) this.inflight.delete(artifactHash);
    }
  }

  private async loadDurable(artifactHash: string): Promise<ComputeArtifact | null> {
    const artifact = await this.durable.get(artifactHash);
    if (artifact) await Promise.all(this.caches.map((cache) => cache.put(artifact)));
    return artifact;
  }

  async put(artifact: ComputeArtifact): Promise<ComputeArtifactPutResult> {
    const result = await this.durable.put(artifact);
    await Promise.all(this.caches.map((cache) => cache.put(artifact)));
    return result;
  }
}
