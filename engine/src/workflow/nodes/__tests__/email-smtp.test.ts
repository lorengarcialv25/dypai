import { describe, it, expect } from "bun:test";
import { EmailSmtpNode, SmtpCredentials } from "../email-smtp";
import { mockContext } from "./helpers";

/**
 * Email SMTP tests validate parameter handling and error cases.
 * Actual email sending requires SMTP server and is not tested here.
 */
describe("Email SMTP Node", () => {
  it("throws on missing required fields", async () => {
    const ctx = mockContext(
      { from: "", to: "", subject: "", body: "" },
      { credentials: { host: "smtp.test.com", port: "587", username: "user", password: "pass" } }
    );
    expect(EmailSmtpNode.run(ctx)).rejects.toThrow("required");
  });

  it("throws on missing credentials", async () => {
    const ctx = mockContext(
      { from: "a@b.com", to: "c@d.com", subject: "Test", body: "Hello", body_type: "text" },
      { credentials: {} }
    );
    expect(EmailSmtpNode.run(ctx)).rejects.toThrow("credentials");
  });

  it("has correct node metadata", () => {
    expect(EmailSmtpNode.type).toBe("email_smtp");
    expect(EmailSmtpNode.category).toBe("Communication");
    expect(EmailSmtpNode.credentials).toEqual({ type: "smtp", required: true });
  });

  it("has valid credential definition", () => {
    expect(SmtpCredentials.name).toBe("smtp");
    expect(SmtpCredentials.schema_json.properties).toHaveLength(5);
    expect(SmtpCredentials.schema_json.properties.find((p) => p.name === "host")).toBeDefined();
    expect(SmtpCredentials.schema_json.properties.find((p) => p.name === "password")).toBeDefined();
  });
});
