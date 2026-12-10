import { describe, expect, test } from "bun:test";
import { checkJwtEndpointRoleAccess } from "../rbac";

describe("checkJwtEndpointRoleAccess", () => {
  test("allows any authenticated JWT when allowed_roles is empty", () => {
    const result = checkJwtEndpointRoleAccess([], { role: "admin" });
    expect(result.allowed).toBe(true);
  });

  test('allows any JWT when allowed_roles includes legacy "authenticated"', () => {
    const admin = checkJwtEndpointRoleAccess(["authenticated"], { role: "admin" });
    expect(admin.allowed).toBe(true);

    const viewer = checkJwtEndpointRoleAccess(
      ["authenticated"],
      { role: "authenticated", app_role: "viewer" },
    );
    expect(viewer.allowed).toBe(true);
  });

  test("allows admin when allowed_roles is admin", () => {
    const result = checkJwtEndpointRoleAccess(
      ["admin"],
      { role: "authenticated", app_role: "admin" },
    );
    expect(result.allowed).toBe(true);
  });

  test("rejects viewer when allowed_roles is admin only", () => {
    const result = checkJwtEndpointRoleAccess(
      ["admin"],
      { role: "authenticated", app_role: "viewer" },
    );
    expect(result.allowed).toBe(false);
  });

  test("allows service_role even when not listed", () => {
    const result = checkJwtEndpointRoleAccess(
      ["admin"],
      { role: "service_role" },
    );
    expect(result.allowed).toBe(true);
  });

  test("allows when JWT role matches directly", () => {
    const result = checkJwtEndpointRoleAccess(
      ["warehouse_manager"],
      { role: "warehouse_manager" },
    );
    expect(result.allowed).toBe(true);
  });
});
