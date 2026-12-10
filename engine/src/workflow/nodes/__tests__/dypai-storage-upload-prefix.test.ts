import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { StorageClient } from "../../../core/storage";
import { DypaiStorageUploadNode } from "../dypai-storage/actions/upload";

// A bare filename must not sign a key with a "./" segment: browsers normalise
// "/bucket/./file" to "/bucket/file" before sending the PUT, so the S3
// signature (computed over the literal path) never matches.
describe("dypai_storage upload prefix", () => {
  const spies: Array<{ mockRestore(): void }> = [];
  afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });

  const sign = async (file_path: string, prefix?: string) => {
    const signUpload = spyOn(StorageClient.prototype, "signUpload").mockResolvedValue({ upload_url: "u" } as any);
    spies.push(signUpload);
    await DypaiStorageUploadNode.run({
      input: { bucket: "b", file_path, content_type: "text/plain", size_bytes: 1, ...(prefix ? { prefix } : {}) },
      context: { currentUser: null },
    } as any);
    return signUpload.mock.calls[0];
  };

  it("passes no prefix for a bare filename", async () => {
    expect((await sign("hola.txt"))[4]).toBeUndefined();
  });

  it("keeps the folder of a nested path", async () => {
    expect((await sign("docs/hola.txt"))[4]).toBe("docs");
  });

  it("keeps an explicit prefix", async () => {
    expect((await sign("hola.txt", "media"))[4]).toBe("media");
  });
});
