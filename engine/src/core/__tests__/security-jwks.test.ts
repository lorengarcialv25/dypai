/**
 * security-jwks.test.ts — Regression test for the 2026-07-08 prod auth outage.
 *
 * Incident: `getProjectJwks()` in `../security.ts` fetched the internal JWKS
 * endpoint at a hardcoded "/auth/jwks" path. better-auth is actually mounted
 * at `AUTH_BASE_PATH` (exported from `../auth-service.ts`, currently
 * "/api/v0/auth"), so the internal fetch 404'd for EVERY project. Every JWT
 * verification failed as a result, and every app in the pool lost auth until
 * the engine was rolled back. The fix builds the JWKS Request URL from
 * `AUTH_BASE_PATH` instead of a hardcoded string:
 *
 *   new Request(`http://internal${AUTH_BASE_PATH}/jwks`, { method: "GET" })
 *
 * This test fakes `getAuthInstance`/`AUTH_BASE_PATH` (via `mock.module` on
 * "../auth-service") to capture the URL the internal fetch actually uses, and
 * fails loudly if the JWKS fetch path ever drifts from the real basePath again.
 *
 * We deliberately do NOT hardcode the "/api/v0/auth" string here — we import
 * the REAL `AUTH_BASE_PATH` constant from the real module before mocking it,
 * so the test tracks whatever the real basePath is and only fails when
 * security.ts's fetch construction diverges from it.
 */
import { describe, test, expect, mock, beforeEach } from "bun:test";
import { requestProjectIdStorage } from "../db";

// Import the REAL auth-service first to read the actual AUTH_BASE_PATH value.
const real = await import("../auth-service");
const REAL_AUTH_BASE_PATH: string = real.AUTH_BASE_PATH;

if (!REAL_AUTH_BASE_PATH || typeof REAL_AUTH_BASE_PATH !== "string") {
  throw new Error(
    "auth-service.ts no exporta AUTH_BASE_PATH como string — el test no puede " +
      "verificar la alineación de la ruta JWKS sin el valor real."
  );
}

let capturedUrl: string | null = null;
let mockJwksStatus = 200;

// Fake the auth-service module that security.ts dynamically imports
// (`await import("./auth-service")` inside getProjectJwks). We keep the REAL
// AUTH_BASE_PATH value (re-exported, not invented) and replace getAuthInstance
// with a fake whose handler just records the request URL it was called with.
mock.module("../auth-service", () => ({
  AUTH_BASE_PATH: REAL_AUTH_BASE_PATH,
  getAuthInstance: async () => ({
    handler: async (request: Request) => {
      capturedUrl = request.url;
      return new Response(JSON.stringify({ keys: [] }), { status: mockJwksStatus });
    },
  }),
}));

// Import AFTER mocking so security.ts's dynamic import resolves to the fake above.
const { decodeToken, invalidateJwksCache } = await import("../security");

describe("getProjectJwks — internal JWKS fetch path (regression: jul-08 prod auth outage)", () => {
  beforeEach(() => {
    capturedUrl = null;
    mockJwksStatus = 200;
    invalidateJwksCache();
  });

  test("builds the JWKS request URL from AUTH_BASE_PATH, not a hardcoded /auth/jwks", async () => {
    await requestProjectIdStorage.run("proj-jwks-regression-ok", async () => {
      try {
        // Any token works — we only care about the URL the internal fetch used.
        // With an empty keyset, jose has nothing to verify against and may throw
        // downstream of the fetch; that's expected here and intentionally ignored
        // so the URL assertion below still runs.
        await decodeToken("not-a-real-jwt");
      } catch {
        // Expected — see comment above. The capture already happened by now.
      }
    });

    expect(capturedUrl).not.toBeNull();

    // (a) must end EXACTLY in `${AUTH_BASE_PATH}/jwks`.
    expect(capturedUrl!.endsWith(`${REAL_AUTH_BASE_PATH}/jwks`)).toBe(true);

    // (b) must NOT be the legacy hardcoded path that caused the outage.
    expect(capturedUrl).not.toBe("http://internal/auth/jwks");
    expect(capturedUrl).not.toContain("http://internal/auth/jwks");
  });

  test("surfaces a clear error when the internal JWKS fetch 404s (what actually happened in prod)", async () => {
    mockJwksStatus = 404;

    let thrown: any = null;
    await requestProjectIdStorage.run("proj-jwks-regression-404", async () => {
      try {
        await decodeToken("not-a-real-jwt");
      } catch (error) {
        thrown = error;
      }
    });

    // The fetch still had to happen (and to the right URL) before it could fail.
    expect(capturedUrl).not.toBeNull();
    expect(capturedUrl!.endsWith(`${REAL_AUTH_BASE_PATH}/jwks`)).toBe(true);

    // (c) the error must be the diagnosable one from security.ts, not a generic
    // downstream jose failure — this is what should have paged someone faster.
    expect(thrown).not.toBeNull();
    expect(String(thrown?.message)).toContain("JWKS fetch failed (404)");
  });
});
