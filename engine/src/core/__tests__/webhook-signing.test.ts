import { describe, expect, test } from "bun:test";
import { deriveTelegramSecretToken, computeTwilioSignature } from "../webhook-signing";

describe("deriveTelegramSecretToken", () => {
  test("is deterministic for the same project secret + webhook name", () => {
    const a = deriveTelegramSecretToken("jwt-secret", "my-bot");
    const b = deriveTelegramSecretToken("jwt-secret", "my-bot");
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/); // valid Telegram secret_token charset
  });

  test("differs across projects and across webhook names", () => {
    expect(deriveTelegramSecretToken("s1", "bot")).not.toBe(deriveTelegramSecretToken("s2", "bot"));
    expect(deriveTelegramSecretToken("s1", "botA")).not.toBe(deriveTelegramSecretToken("s1", "botB"));
  });
});

describe("computeTwilioSignature", () => {
  // HMAC-SHA1 over url + alphabetically-sorted key+value pairs (Twilio's scheme).
  // Verified behaviorally; the exact wire value is validated against real Twilio
  // traffic before router enforcement is enabled (opt-in).
  test("is deterministic and independent of param insertion order", () => {
    const url = "https://x.com/hook";
    const a = computeTwilioSignature("token", url, { A: "1", B: "2" });
    const b = computeTwilioSignature("token", url, { B: "2", A: "1" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9+/]+=*$/); // base64
  });

  test("changes with a different auth token or tampered params", () => {
    const url = "https://x.com/hook";
    const params = { A: "1", B: "2" };
    const good = computeTwilioSignature("token", url, params);
    expect(computeTwilioSignature("other", url, params)).not.toBe(good);
    expect(computeTwilioSignature("token", url, { A: "1", B: "3" })).not.toBe(good);
  });
});
