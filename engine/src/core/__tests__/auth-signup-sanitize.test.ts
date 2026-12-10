import { describe, expect, test } from "bun:test";
import { sanitizeSignupRequestBody } from "../auth-service";

describe("sanitizeSignupRequestBody", () => {
  test("strips role and keeps allowlisted signup fields", () => {
    const { body, strippedFields, requestedRole } = sanitizeSignupRequestBody({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      role: "admin",
      callbackURL: "https://app.example.com/welcome",
    });

    expect(strippedFields).toEqual(["role"]);
    expect(body).toEqual({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      callbackURL: "https://app.example.com/welcome",
    });
    expect(body.role).toBeUndefined();
    expect(requestedRole).toBeNull();
  });

  test("consumes top-level requested_role before better-auth", () => {
    const { body, requestedRole, strippedFields } = sanitizeSignupRequestBody({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      requested_role: "student",
    });

    expect(requestedRole).toBe("student");
    expect(strippedFields).toEqual([]);
    expect(body.requested_role).toBeUndefined();
  });

  test("consumes metadata.requested_role and preserves other metadata keys", () => {
    const { body, requestedRole } = sanitizeSignupRequestBody({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      metadata: JSON.stringify({
        company: "Acme",
        requested_role: "teacher",
      }),
    });

    expect(requestedRole).toBe("teacher");
    expect(body.metadata).toBe(JSON.stringify({ company: "Acme" }));
  });

  test("consumes requested_role from metadata object input", () => {
    const { body, requestedRole } = sanitizeSignupRequestBody({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      metadata: {
        requested_role: "teacher",
        locale: "es",
      },
    });

    expect(requestedRole).toBe("teacher");
    expect(body.metadata).toBe(JSON.stringify({ locale: "es" }));
  });

  test("strips signup_token and signupToken from forwarded body", () => {
    const { body, strippedFields } = sanitizeSignupRequestBody({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      signup_token: "abc123",
      signupToken: "def456",
    });

    expect(strippedFields).toEqual([]);
    expect(body.signup_token).toBeUndefined();
    expect(body.signupToken).toBeUndefined();
  });

  test("strips arbitrary extra fields without failing", () => {
    const { body, strippedFields } = sanitizeSignupRequestBody({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      role: "admin",
      full_name: "Admin User",
      company: "DYPAI",
      is_superuser: true,
    });

    expect(strippedFields).toEqual(["role", "full_name", "company", "is_superuser"]);
    expect(body).toEqual({
      email: "user@example.com",
      password: "secret123",
      name: "User",
    });
  });

  test("preserves callbackUrl alias", () => {
    const { body } = sanitizeSignupRequestBody({
      email: "user@example.com",
      password: "secret123",
      name: "User",
      callbackUrl: "https://app.example.com/callback",
    });

    expect(body.callbackUrl).toBe("https://app.example.com/callback");
  });

  test("handles empty or invalid body fail-open", () => {
    expect(sanitizeSignupRequestBody({})).toEqual({
      body: {},
      requestedRole: null,
      strippedFields: [],
    });
    expect(sanitizeSignupRequestBody(null as any)).toEqual({
      body: {},
      requestedRole: null,
      strippedFields: [],
    });
  });
});
