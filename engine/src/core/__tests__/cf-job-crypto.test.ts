import { describe, it, expect } from "bun:test";
import { createDecipheriv } from "node:crypto";
import { encryptJobSecrets } from "../cf-functions/job-crypto";

// Réplica EXACTA del descifrado del bundler (dypai-cf-bundler/src/crypto.js) para
// verificar que el formato que produce el engine es compatible (mismo contrato). Si
// este test se rompe, los secrets cifrados engine→bundler dejarían de funcionar.
function bundlerDecrypt(encB64: string, keyB64: string) {
  const key = Buffer.from(keyB64, "base64");
  const buf = Buffer.from(encB64, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString("utf8"));
}

const KEY = Buffer.alloc(32, 7).toString("base64"); // 32 bytes válidos

describe("CF job secret crypto (engine encrypt ↔ bundler decrypt contract)", () => {
  it("roundtrips, incluido unicode", () => {
    const secret = { STRIPE_KEY: "sk_live_x", U: "héllo-ünïcode-🔐" };
    expect(bundlerDecrypt(encryptJobSecrets(secret, KEY), KEY)).toEqual(secret);
  });

  it("el ciphertext no filtra el valor en claro", () => {
    const enc = encryptJobSecrets({ K: "sk_live_supersecret" }, KEY);
    expect(enc.includes("sk_live")).toBe(false);
  });

  it("clave equivocada → falla (auth GCM)", () => {
    const enc = encryptJobSecrets({ a: "b" }, KEY);
    expect(() => bundlerDecrypt(enc, Buffer.alloc(32, 9).toString("base64"))).toThrow();
  });

  it("rechaza clave que no sea de 32 bytes", () => {
    expect(() => encryptJobSecrets({}, Buffer.alloc(16).toString("base64"))).toThrow();
  });
});
