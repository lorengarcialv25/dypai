import { describe, expect, test } from "bun:test";
import { assertObjectPathInProject } from "../storage-r2";

// Guards M4: verifyUpload must reject a client-supplied filePath that is not
// under the project's own bucket prefix (cross-tenant HEAD / metadata poisoning).
describe("assertObjectPathInProject (storage tenant isolation, M4)", () => {
  test("allows a path under the project's bucket prefix", () => {
    expect(() => assertObjectPathInProject("proj1/avatars/pic.png", "proj1", "avatars")).not.toThrow();
    expect(() => assertObjectPathInProject("proj1/avatars/sub/dir/pic.png", "proj1", "avatars")).not.toThrow();
  });

  test("rejects a path belonging to another project", () => {
    expect(() => assertObjectPathInProject("proj2/avatars/pic.png", "proj1", "avatars")).toThrow();
  });

  test("rejects a path for another bucket of the same project", () => {
    expect(() => assertObjectPathInProject("proj1/other/pic.png", "proj1", "avatars")).toThrow();
  });

  test("rejects traversal / empty / non-prefixed paths", () => {
    expect(() => assertObjectPathInProject("../../etc/passwd", "proj1", "avatars")).toThrow();
    expect(() => assertObjectPathInProject("", "proj1", "avatars")).toThrow();
    expect(() => assertObjectPathInProject(undefined as any, "proj1", "avatars")).toThrow();
  });
});
