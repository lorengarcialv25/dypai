import { afterEach, describe, expect, mock, test } from "bun:test";

const sqlMock = mock(async () => [] as unknown[]);

// `mock.module` is global in bun: it replaces the module for every test file that
// runs after this one. Returning only `sql` erased every other export of core/db
// and broke unrelated suites downstream. Pass the real module through and mock
// only what this file actually needs.
const actualDb = await import("../../core/db");

mock.module("../../core/db", () => ({
  ...actualDb,
  sql: (...args: unknown[]) => sqlMock(...args),
}));

const {
  DebugIdentityNotFoundError,
  IDENTITY_NOT_FOUND,
  resolveDebugIdentity,
} = await import("../resolveDebugIdentity");

describe("resolveDebugIdentity", () => {
  afterEach(() => {
    sqlMock.mockReset();
    sqlMock.mockImplementation(async () => []);
  });

  test("passes through explicit id without DB lookup", async () => {
    const result = await resolveDebugIdentity({
      id: "nanoid_user_abc123",
      email: "owner@example.com",
      role: "authenticated",
    });

    expect(result).toEqual({
      id: "nanoid_user_abc123",
      email: "owner@example.com",
      role: "authenticated",
    });
    expect(sqlMock).not.toHaveBeenCalled();
  });

  test("resolves email to auth user id", async () => {
    sqlMock.mockImplementationOnce(async () => [
      {
        id: "nanoid_user_abc123",
        email: "owner@example.com",
        role: "authenticated",
      },
    ]);

    const result = await resolveDebugIdentity({ email: "owner@example.com" });

    expect(result).toEqual({
      id: "nanoid_user_abc123",
      email: "owner@example.com",
      role: "authenticated",
    });
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  test("falls back to legacy auth.users when auth.user is absent", async () => {
    sqlMock
      .mockImplementationOnce(async () => {
        const error = new Error('relation "auth.user" does not exist') as Error & { code: string };
        error.code = "42P01";
        throw error;
      })
      .mockImplementationOnce(async () => [
        {
          id: "5e5e5e5e-0000-4000-8000-00000000009e",
          email: "legacy@example.com",
          role: "authenticated",
          metadata: { name: "Legacy User" },
          app_metadata: { role: "customer" },
        },
      ]);

    const result = await resolveDebugIdentity({ email: "legacy@example.com" });

    expect(result).toEqual({
      id: "5e5e5e5e-0000-4000-8000-00000000009e",
      email: "legacy@example.com",
      role: "authenticated",
      metadata: { name: "Legacy User" },
      app_metadata: { role: "customer" },
    });
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  test("tries legacy auth.users when better-auth has no match", async () => {
    sqlMock
      .mockImplementationOnce(async () => [])
      .mockImplementationOnce(async () => [
        {
          id: "legacy-user-id",
          email: "owner@example.com",
          role: "admin",
        },
      ]);

    const result = await resolveDebugIdentity({ email: "owner@example.com" });

    expect(result).toEqual({
      id: "legacy-user-id",
      email: "owner@example.com",
      role: "admin",
    });
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  test("throws identity_not_found when email is missing in supported auth tables", async () => {
    sqlMock.mockImplementation(async () => []);

    await expect(resolveDebugIdentity({ email: "missing@example.com" })).rejects.toMatchObject({
      name: "DebugIdentityNotFoundError",
      errorCategory: IDENTITY_NOT_FOUND,
    });
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  test("returns null when neither id nor email is provided", async () => {
    const result = await resolveDebugIdentity({});
    expect(result).toBeNull();
    expect(sqlMock).not.toHaveBeenCalled();
  });
});
