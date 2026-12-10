import { describe, it, expect } from "bun:test";
import jwt from "jsonwebtoken";
import { resolveServiceRoleSecret } from "../security";

/**
 * Service-role authority must be project-scoped in pool mode.
 *
 * Two process-wide paths used to grant it on every tenant this engine serves:
 * a static ADMIN_API_KEY compared ahead of any project scoping, and a fallback
 * chain that reached GOTRUE_JWT_SECRET / JWT_SECRET / SECRET_KEY when the
 * project secret was missing. Neither was reachable in production only because
 * those variables happened to be unset — protection by absence, one `kubectl
 * set env` or one copied .env away from being a master key over every project.
 *
 * Tested through the pure rule rather than the module's ambient state:
 * `isPoolMode()` reads PROJECT_ID, which a developer's .env sets and CI does
 * not, so anything keyed on it passes in one place and fails in the other.
 */
describe("service-role secret scope", () => {
  it("uses the project's own secret in pool mode", () => {
    expect(resolveServiceRoleSecret(true, "project-a-secret", "process-wide")).toBe("project-a-secret");
  });

  it("never falls back to a process-wide secret in pool mode", () => {
    // The regression that matters: with no project resolved, the answer is
    // nothing at all. A caller that gets "" fails closed rather than being
    // handed authority over whichever tenant it happens to be addressing.
    expect(resolveServiceRoleSecret(true, "", "process-wide")).toBe("");
  });

  it("keeps the fallback for dedicated engines, which serve one tenant", () => {
    expect(resolveServiceRoleSecret(false, "", "process-wide")).toBe("process-wide");
    expect(resolveServiceRoleSecret(false, "project-a-secret", "process-wide")).toBe("project-a-secret");
  });

  it("makes one tenant's service-role token useless against another", () => {
    const secretA = resolveServiceRoleSecret(true, "project-a-secret", "process-wide");
    const secretB = resolveServiceRoleSecret(true, "project-b-secret", "process-wide");
    expect(secretA).not.toBe(secretB);

    const tokenFromA = jwt.sign({ role: "service_role" }, secretA, { algorithm: "HS256" });
    expect(jwt.verify(tokenFromA, secretA, { algorithms: ["HS256"] })).toMatchObject({ role: "service_role" });
    // Same token, project B's subdomain: the signature no longer checks out.
    expect(() => jwt.verify(tokenFromA, secretB, { algorithms: ["HS256"] })).toThrow();
  });

  it("leaves no static key that both tenants would accept", () => {
    // If any process-wide value could still satisfy pool mode, these two would
    // resolve to the same secret and one token would open both.
    const forA = resolveServiceRoleSecret(true, "project-a-secret", "shared-static-key");
    const forB = resolveServiceRoleSecret(true, "project-b-secret", "shared-static-key");
    expect([forA, forB]).not.toContain("shared-static-key");
  });
});
