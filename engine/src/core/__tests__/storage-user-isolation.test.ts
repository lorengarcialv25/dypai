import { describe, expect, it } from "bun:test";
import { StorageClient } from "../storage";

describe("StorageClient user isolation", () => {
  it("keeps authenticated requests project-scoped by default", () => {
    const client = new StorageClient(undefined, { id: "user-a", role: "authenticated" }) as any;

    expect(client.scopeName("documents/shared.pdf")).toBe("documents/shared.pdf");
    expect(client.scopeName("users/user-b/shared.pdf")).toBe("users/user-b/shared.pdf");
    expect(client.scopePrefix("documents")).toBe("documents");
    expect(client.scopePrefix()).toBeUndefined();
  });

  it("namespaces object names and prefixes for authenticated users", () => {
    const client = new StorageClient(undefined, { id: "user-a", role: "authenticated" }, "user") as any;

    expect(client.scopeName("avatar.png")).toBe("users/user-a/avatar.png");
    expect(client.scopePrefix("documents")).toBe("users/user-a/documents");
    expect(client.scopePrefix()).toBe("users/user-a/");
  });

  it("does not double-prefix an already scoped path", () => {
    const client = new StorageClient(undefined, { id: "user-a", role: "authenticated" }, "user") as any;
    expect(client.scopeName("users/user-a/avatar.png")).toBe("users/user-a/avatar.png");
  });

  it("rejects explicit paths belonging to a different user", () => {
    const client = new StorageClient(undefined, { id: "user-a", role: "authenticated" }, "user") as any;
    expect(() => client.scopeName("users/user-b/private.pdf")).toThrow("another user");
    expect(() => client.scopePrefix("users/user-b")).toThrow("another user");
  });

  it("keeps service-role/admin storage project-wide", () => {
    const client = new StorageClient(undefined, { id: "service_role", role: "service_role" }, "user") as any;
    expect(client.scopeName("shared/file.txt")).toBe("shared/file.txt");
    expect(client.scopePrefix("shared")).toBe("shared");
  });
});
