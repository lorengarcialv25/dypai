import { describe, expect, it } from "bun:test";
import { DypaiStorageNode } from "../dypai-storage";
import { NODE_DOCS } from "../node-docs";

// Save-time contract mirrored by @dypai-ai/workflow-core (storage_missing_path):
// upload needs a non-empty file_path, literal or placeholder. The runtime still
// inherits the other Smart Upload fields from the HTTP body.
const UPLOAD_PATH_MISSING = "'upload' requires 'file_path' (the destination path in the bucket).";

function uploadIssues(params: Record<string, unknown>) {
  return DypaiStorageNode.validate({ operation: "upload", bucket: "boards", ...params })
    .map((issue) => issue.detail);
}

describe("dypai_storage upload path contract", () => {
  it("rejects upload without file_path", () => {
    expect(uploadIssues({})).toContain(UPLOAD_PATH_MISSING);
    expect(uploadIssues({ file_path: "" })).toContain(UPLOAD_PATH_MISSING);
  });

  it("accepts the shapes the Flow compiler emits for an explicit path", () => {
    expect(uploadIssues({ file_path: "banners/cover.png" })).toEqual([]);
    expect(uploadIssues({ file_path: "${input.file_path}" })).toEqual([]);
    expect(uploadIssues({ file_path: "${vars.lookup[0].storage_path}" })).toEqual([]);
  });

  it("documents upload with an explicit path", () => {
    const doc = NODE_DOCS.dypai_storage;
    const text = JSON.stringify(doc);
    expect(text).not.toMatch(/storage\.upload\(\{\s*bucket\s*\}\)/);
    expect(doc.example.description).toContain('storage.upload({ bucket, path: ref.input("file_path") })');
  });
});
