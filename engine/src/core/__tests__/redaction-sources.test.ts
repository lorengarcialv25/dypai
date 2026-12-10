import { describe, expect, test } from "bun:test";
import { buildRedactionSources } from "../redaction-sources";
import { redactSecrets } from "../redact-secrets";

describe("buildRedactionSources", () => {
  test("names a project secret so the trace says which one leaked", () => {
    const sources = buildRedactionSources([
      { name: "STRIPE_KEY", type: "custom", decrypted: { value: "sk_live_abcdef123456" } },
    ]);
    expect(sources).toEqual([{ name: "STRIPE_KEY", value: "sk_live_abcdef123456" }]);
  });

  test("accepts a project secret stored as a bare string, not just { value }", () => {
    const sources = buildRedactionSources([
      { name: "PLAIN", type: "custom", decrypted: "bare-secret-value" },
    ]);
    expect(sources).toEqual([{ name: "PLAIN", value: "bare-secret-value" }]);
  });

  test("flattens a credential object to every string it carries", () => {
    // The DYP-348 incident was an OAuth credential, not a project secret: the
    // token sits nested inside the object, so the object itself is not the thing
    // to match on.
    const sources = buildRedactionSources([
      {
        name: "my-oauth",
        type: "oauth2",
        decrypted: { access_token: "ya29.a0AfH6SM", refresh_token: "1//0gLONGREFRESH", expires_in: 3599 },
      },
    ]);
    const values = sources.map((s) => s.value);
    expect(values).toContain("ya29.a0AfH6SM");
    expect(values).toContain("1//0gLONGREFRESH");
    // Numbers are not secrets and would cause false positives everywhere.
    expect(values).not.toContain(3599);
    expect(sources.every((s) => s.name === "credential")).toBe(true);
  });

  test("drops values too short to match without false positives", () => {
    const sources = buildRedactionSources([
      { name: "c", type: "basic", decrypted: { user: "ab", password: "long-enough-secret" } },
    ]);
    expect(sources.map((s) => s.value)).toEqual(["long-enough-secret"]);
  });

  test("does not emit a source for a project secret with no name", () => {
    expect(buildRedactionSources([{ name: null, type: "custom", decrypted: { value: "orphan-secret" } }])).toEqual([]);
  });

  // The point of the whole exercise: what gets archived must not carry the token.
  test("the sources it builds actually redact an OAuth token out of a response", () => {
    const sources = buildRedactionSources([
      { name: "STRIPE_KEY", type: "custom", decrypted: { value: "sk_live_abcdef123456" } },
      { name: "my-oauth", type: "oauth2", decrypted: { access_token: "ya29.a0AfH6SM" } },
    ]);

    const archived = redactSecrets(
      { ok: true, echo: { token: "ya29.a0AfH6SM", key: "sk_live_abcdef123456" }, count: 2 },
      sources,
    );

    expect(JSON.stringify(archived)).not.toContain("ya29.a0AfH6SM");
    expect(JSON.stringify(archived)).not.toContain("sk_live_abcdef123456");
    expect((archived as any).echo.key).toBe("[secret:STRIPE_KEY]");
    expect((archived as any).count).toBe(2);
  });
});
