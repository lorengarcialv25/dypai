import { describe, expect, test } from "bun:test";
import { requestConfigStorage } from "../db";
import { decryptData, encryptData } from "../encryption";

// Standard Fernet key = url-safe base64 of 32 bytes (with padding).
const fernetKey = (seed: string) =>
  Buffer.from(seed.padEnd(32, "0").slice(0, 32)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
const KEY = fernetKey("0123456789abcdef0123456789abcdef");
const OTHER_KEY = fernetKey("zyxwvutsrqponmlkjihgfedcba987654");

const withKey = <T>(key: string | undefined, fn: () => T): T =>
  requestConfigStorage.run({ encryption_key: key } as any, fn);

describe("decryptData (M14 fail-open)", () => {
  test("passes through legacy plaintext (not a Fernet token)", () => {
    expect(withKey(KEY, () => decryptData("sk_live_plaintext_value"))).toBe("sk_live_plaintext_value");
  });

  test("round-trips a Fernet token with the correct key", () => {
    const token = withKey(KEY, () => encryptData("my-secret"));
    expect(typeof token).toBe("string");
    expect(withKey(KEY, () => decryptData(token as string))).toBe("my-secret");
  });

  test("THROWS on a Fernet token decrypted with the WRONG key — never leaks ciphertext", () => {
    const token = withKey(KEY, () => encryptData("my-secret")) as string;
    let outcome: any = "DID_NOT_THROW";
    try {
      outcome = withKey(OTHER_KEY, () => decryptData(token));
    } catch {
      outcome = "THREW";
    }
    expect(outcome).toBe("THREW"); // must NOT return the raw token (ciphertext)
  });
});
