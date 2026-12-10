import { afterEach, describe, expect, test } from "bun:test";
import { Fernet } from "fernet-nodejs";
import { getSettings } from "../config";
import { decryptPlatformValue, keyFingerprint, parseKeyList, platformFernetKeys, PlatformDecryptError } from "../platform-keys";
import { decryptSafe } from "../project-config";

const settings = getSettings() as any;
const saved = {
  primary: settings.PLATFORM_ENCRYPTION_KEY,
  previous: settings.PLATFORM_ENCRYPTION_KEYS_PREVIOUS,
};
const OLD = Fernet.generateKey();
const NEW = Fernet.generateKey();
const OTHER = Fernet.generateKey();

// Core stores Fernet(json.dumps(value)): a string is encrypted with its quotes.
const coreEncrypt = (key: string, value: unknown) => new Fernet(key).encrypt(JSON.stringify(value));

const setKeys = (primary?: string, previous?: string) => {
  settings.PLATFORM_ENCRYPTION_KEY = primary;
  settings.PLATFORM_ENCRYPTION_KEYS_PREVIOUS = previous;
};

afterEach(() => setKeys(saved.primary, saved.previous));

describe("platform Fernet keys (rotation)", () => {
  test("without previous keys only the primary opens values (unchanged behaviour)", () => {
    setKeys(OLD);
    expect(platformFernetKeys()).toEqual([OLD]);
    expect(decryptSafe(coreEncrypt(OLD, "jwt"), "jwt_secret")).toBe("jwt");
    expect(() => decryptSafe(coreEncrypt(NEW, "jwt"), "jwt_secret")).toThrow(PlatformDecryptError);
  });

  test("a previous key still decrypts during the rotation, in both orders", () => {
    setKeys(NEW, ` ${OLD} ,`);
    expect(decryptSafe(coreEncrypt(OLD, "old-secret"))).toBe("old-secret");
    expect(decryptSafe(coreEncrypt(NEW, "new-secret"))).toBe("new-secret");
    setKeys(OLD, NEW); // rollback order
    expect(decryptSafe(coreEncrypt(NEW, "new-secret"))).toBe("new-secret");
  });

  test("a Fernet token no key opens THROWS instead of returning the ciphertext", () => {
    setKeys(NEW, OLD);
    const foreign = coreEncrypt(OTHER, "postgresql://u:p@h/db");
    let out: unknown = "DID_NOT_THROW";
    try {
      out = decryptSafe(foreign, "connection_uri_encrypted");
    } catch (e: any) {
      out = e;
    }
    expect(out).toBeInstanceOf(PlatformDecryptError);
    expect(String((out as Error).message)).toContain("connection_uri_encrypted");
    expect(String((out as Error).message)).not.toContain(foreign);
  });

  test("a Fernet token with no platform key configured throws", () => {
    setKeys(undefined, undefined);
    expect(() => decryptPlatformValue(coreEncrypt(OLD, "x"))).toThrow(PlatformDecryptError);
  });

  test("legacy plaintext values (no Fernet shape) pass through", () => {
    setKeys(NEW, OLD);
    for (const legacy of [
      "a1b2c3d4".repeat(8), // jwt_secret = token_hex(32)
      "anon-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
      "postgresql://user:pass@dypai-postgres-free-rw:5432/db_1",
      "gAAAAAshort",
    ]) {
      expect(decryptSafe(legacy)).toBe(legacy);
    }
  });

  test("decryptSafe keeps its output shape: quoted JSON string → bare string, others → String()", () => {
    setKeys(NEW);
    expect(decryptSafe(coreEncrypt(NEW, 42))).toBe("42");
    expect(decryptSafe(new Fernet(NEW).encrypt('"quoted"'))).toBe("quoted");
    expect(decryptSafe(null)).toBe("");
  });

  test("duplicates and the primary repeated in the previous list are dropped", () => {
    setKeys(NEW, `${OLD},${NEW},${OLD}`);
    expect(platformFernetKeys()).toEqual([NEW, OLD]);
  });

  test("an invalid previous key fails loudly without echoing it", () => {
    setKeys(NEW, "not-a-fernet-key");
    expect(() => platformFernetKeys()).toThrow("PLATFORM_ENCRYPTION_KEYS_PREVIOUS[1] is not a valid Fernet key");
    try {
      platformFernetKeys();
    } catch (e: any) {
      expect(e.message).not.toContain("not-a-fernet-key");
    }
  });

  test("helpers", () => {
    expect(parseKeyList(undefined)).toEqual([]);
    expect(parseKeyList(" a ,, b,a ")).toEqual(["a", "b"]);
    expect(keyFingerprint(NEW)).toMatch(/^[0-9a-f]{8}$/);
  });
});
