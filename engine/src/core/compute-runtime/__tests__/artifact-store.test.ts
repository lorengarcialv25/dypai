import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildComputeArtifact } from "../artifact";
import {
  computeArtifactObjectKey,
  decodeComputeArtifactBundle,
  encodeComputeArtifactBundle,
} from "../artifact-bundle";
import {
  FileSystemComputeArtifactCache,
  MemoryComputeArtifactCache,
  TieredComputeArtifactStore,
  type ComputeArtifactPutResult,
  type ComputeArtifactStore,
} from "../artifact-store";
import type { ComputeArtifact } from "../contracts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function artifact(createdAt = "2026-07-11T00:00:00.000Z"): ComputeArtifact {
  return buildComputeArtifact({
    projectId: "project-a",
    endpointId: "endpoint-a",
    nodeId: "node-a",
    userCode: "async function main(data) { return data.value + 1; }",
    createdAt,
  });
}

class CountingStore implements ComputeArtifactStore {
  reads = 0;
  writes = 0;

  constructor(private value: ComputeArtifact | null, private readonly latencyMs = 0) {}

  async get(): Promise<ComputeArtifact | null> {
    this.reads += 1;
    if (this.latencyMs) await Bun.sleep(this.latencyMs);
    return this.value;
  }

  async put(value: ComputeArtifact): Promise<ComputeArtifactPutResult> {
    this.writes += 1;
    this.value = value;
    const encoded = encodeComputeArtifactBundle(value);
    return { artifactHash: encoded.artifactHash, bundleHash: encoded.bundleHash, created: true };
  }
}

describe("compute artifact bundle", () => {
  it("is byte-for-byte deterministic when only createdAt differs", () => {
    const first = encodeComputeArtifactBundle(artifact("2026-07-11T00:00:00.000Z"));
    const second = encodeComputeArtifactBundle(artifact("2026-07-12T00:00:00.000Z"));
    expect(first.artifactHash).toBe(second.artifactHash);
    expect(first.bundleHash).toBe(second.bundleHash);
    expect(first.bytes).toEqual(second.bytes);
  });

  it("rejects modified bytes and unsafe object keys", () => {
    const encoded = encodeComputeArtifactBundle(artifact());
    const modified = encoded.bytes.slice();
    modified[modified.byteLength - 2] = modified[modified.byteLength - 2]! ^ 1;
    expect(() => decodeComputeArtifactBundle(modified, encoded.artifactHash, encoded.bundleHash)).toThrow(/hash mismatch/);
    expect(() => computeArtifactObjectKey("../../etc/passwd")).toThrow(/SHA-256/);
  });
});

describe("tiered compute artifact storage", () => {
  it("writes atomically and evicts a corrupt local cache entry", async () => {
    const root = await mkdtemp(join(tmpdir(), "dypai-artifact-cache-"));
    roots.push(root);
    const cache = new FileSystemComputeArtifactCache(root);
    const value = artifact();
    await cache.put(value);
    expect((await cache.get(value.manifest.artifactHash))?.source).toBe(value.source);

    const path = cache.pathFor(value.manifest.artifactHash);
    const bytes = await readFile(path);
    bytes[bytes.byteLength - 2] = bytes[bytes.byteLength - 2]! ^ 1;
    await chmod(path, 0o640);
    await writeFile(path, bytes);
    expect(await cache.get(value.manifest.artifactHash)).toBeNull();
    expect(cache.metrics.corruptions).toBe(1);
  });

  it("coalesces simultaneous cold reads and serves later reads from L0", async () => {
    const value = artifact();
    const durable = new CountingStore(value, 15);
    const memory = new MemoryComputeArtifactCache();
    const store = new TieredComputeArtifactStore([memory], durable);

    const results = await Promise.all(Array.from({ length: 40 }, () => store.get(value.manifest.artifactHash)));
    expect(results.every((result) => result?.manifest.artifactHash === value.manifest.artifactHash)).toBe(true);
    expect(durable.reads).toBe(1);

    await store.get(value.manifest.artifactHash);
    expect(durable.reads).toBe(1);
    expect(memory.metrics.hits).toBe(1);
  });
});
