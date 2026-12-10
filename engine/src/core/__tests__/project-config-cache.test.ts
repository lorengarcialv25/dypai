import { afterEach, describe, expect, test } from "bun:test";
import { Fernet } from "fernet-nodejs";
import { getSettings } from "../config";
import { encryptCacheBlob, decryptCacheBlob } from "../config-crypto";

const settings = getSettings() as any;
const KEYS = ["PLATFORM_ENCRYPTION_KEY", "PLATFORM_ENCRYPTION_KEYS_PREVIOUS", "GOTRUE_JWT_SECRET", "JWT_SECRET", "SECRET_KEY"];
const saved = Object.fromEntries(KEYS.map((k) => [k, settings[k]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const k of KEYS) settings[k] = values[k];
};
afterEach(() => setEnv(saved));

const OLD = Fernet.generateKey();
const NEW = Fernet.generateKey();
const blob = JSON.stringify({ jwt_secret: "SUPER_SECRET_XYZ", db_password: "PW", project_id: "p1" });

// Guards C12: the shared-Redis project-config cache must not store per-project
// secrets in plaintext.
describe("project config cache encryption (C12)", () => {
  test("round-trips a config blob", () => {
    setEnv({ PLATFORM_ENCRYPTION_KEY: OLD });
    expect(decryptCacheBlob(encryptCacheBlob(blob))).toBe(blob);
  });

  test("encrypted form does not leak the plaintext secret", () => {
    setEnv({ PLATFORM_ENCRYPTION_KEY: OLD });
    const enc = encryptCacheBlob(blob);
    expect(enc.startsWith("v1:")).toBe(true);
    expect(enc).not.toContain("SUPER_SECRET_XYZ");
  });

  test("without any process key, plaintext entries pass through (unchanged)", () => {
    setEnv({});
    expect(encryptCacheBlob(blob)).toBe(blob);
    expect(decryptCacheBlob(blob)).toBe(blob);
  });

  test("with a key, an unencrypted entry is a cache miss, never trusted (Redis forgery)", () => {
    setEnv({ PLATFORM_ENCRYPTION_KEY: OLD });
    expect(decryptCacheBlob(JSON.stringify({ jwt_secret: "attacker-chosen", project_id: "p1" }))).toBeNull();
  });

  test("key rotation: a blob written with a key the pod does not know is a cache miss", () => {
    setEnv({ PLATFORM_ENCRYPTION_KEY: OLD });
    const oldBlob = encryptCacheBlob(blob);
    setEnv({ PLATFORM_ENCRYPTION_KEY: NEW });
    expect(decryptCacheBlob(oldBlob)).toBeNull();
  });

  test("key rotation: new pods still read blobs from old pods via the previous key", () => {
    setEnv({ PLATFORM_ENCRYPTION_KEY: OLD });
    const oldBlob = encryptCacheBlob(blob);
    setEnv({ PLATFORM_ENCRYPTION_KEY: NEW, PLATFORM_ENCRYPTION_KEYS_PREVIOUS: OLD });
    expect(decryptCacheBlob(oldBlob)).toBe(blob);
    const newBlob = encryptCacheBlob(blob);
    // new blobs use the new primary: an old pod (OLD only) gets a miss, not garbage
    setEnv({ PLATFORM_ENCRYPTION_KEY: OLD });
    expect(decryptCacheBlob(newBlob)).toBeNull();
  });

  test("a corrupted blob is a cache miss", () => {
    setEnv({ PLATFORM_ENCRYPTION_KEY: OLD });
    const enc = encryptCacheBlob(blob);
    expect(decryptCacheBlob(enc.slice(0, -4) + "AAAA")).toBeNull();
  });
});
