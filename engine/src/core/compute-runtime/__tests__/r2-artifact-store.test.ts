import { describe, expect, it } from "bun:test";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { buildComputeArtifact } from "../artifact";
import { R2ComputeArtifactStore } from "../r2-artifact-store";

class MemoryS3 {
  object: { body: Uint8Array; metadata: Record<string, string> } | null = null;
  gets = 0;

  async send(command: unknown): Promise<any> {
    if (command instanceof PutObjectCommand) {
      if (this.object) {
        throw Object.assign(new Error("exists"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } });
      }
      this.object = {
        body: new Uint8Array(command.input.Body as Uint8Array),
        metadata: command.input.Metadata || {},
      };
      return {};
    }
    if (command instanceof GetObjectCommand) {
      this.gets += 1;
      if (!this.object) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return {
        Metadata: this.object.metadata,
        Body: { transformToByteArray: async () => this.object!.body },
      };
    }
    if (command instanceof HeadObjectCommand) {
      if (!this.object) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return { Metadata: this.object.metadata, ContentLength: this.object.body.byteLength };
    }
    throw new Error("unexpected command");
  }
}

const config = {
  endpoint: "https://account.r2.cloudflarestorage.com",
  bucket: "dypai-compute-artifacts",
  accessKeyId: "reader-or-writer",
  secretAccessKey: "not-a-real-secret",
};

function artifact() {
  return buildComputeArtifact({
    projectId: "project-a",
    endpointId: "endpoint-a",
    nodeId: "node-a",
    userCode: "function main(data) { return data; }",
    createdAt: "2026-07-11T00:00:00.000Z",
  });
}

describe("R2 compute artifact store", () => {
  it("creates immutable objects and verifies an idempotent retry", async () => {
    const client = new MemoryS3();
    const store = new R2ComputeArtifactStore(config, client);
    const value = artifact();
    expect((await store.put(value)).created).toBe(true);
    expect((await store.put(value)).created).toBe(false);
    expect((await store.get(value.manifest.artifactHash))?.source).toBe(value.source);
    expect(client.gets).toBe(3);
  });

  it("rejects an object whose bytes no longer match its metadata", async () => {
    const client = new MemoryS3();
    const store = new R2ComputeArtifactStore(config, client);
    const value = artifact();
    await store.put(value);
    client.object!.body[client.object!.body.byteLength - 2] ^= 1;
    expect(store.get(value.manifest.artifactHash)).rejects.toThrow(/bundle hash mismatch/);
  });
});
