import { describe, it, expect } from "bun:test";
import { WebhookTriggerNode } from "../webhook-trigger";
import { mockContext } from "./helpers";

// Helper to create webhook-style initial data (mimics what the webhooks router sends)
function webhookContext(
  body: Record<string, any>,
  input: Record<string, any>,
  webhookMeta: Record<string, any> = {}
) {
  const initialData = {
    ...body,
    __webhook__: {
      name: "test-webhook",
      method: "POST",
      headers: {},
      ...webhookMeta,
    },
  };
  return mockContext(input, { initialData });
}

describe("Webhook Trigger Node", () => {
  describe("output modes", () => {
    it("returns body only by default", async () => {
      const ctx = webhookContext(
        { user_id: 42, action: "signup" },
        { auth_mode: "none", output_mode: "body_only" }
      );

      const result = await WebhookTriggerNode.run(ctx);
      expect(result.user_id).toBe(42);
      expect(result.action).toBe("signup");
      expect(result.__webhook__).toBeUndefined(); // stripped
    });

    it("returns full request when requested", async () => {
      const ctx = webhookContext(
        { payload: "data" },
        { auth_mode: "none", output_mode: "full" },
        { name: "my-hook", method: "POST", headers: { "content-type": "application/json" } }
      );

      const result = await WebhookTriggerNode.run(ctx);
      expect(result.body).toEqual({ payload: "data" });
      expect(result.method).toBe("POST");
      expect(result.webhook_name).toBe("my-hook");
      expect(result.headers["content-type"]).toBe("application/json");
    });
  });

  describe("header token auth", () => {
    it("passes with correct token", async () => {
      const ctx = webhookContext(
        { data: "ok" },
        { auth_mode: "header_token", auth_header_name: "X-API-Key", auth_header_value: "secret123", output_mode: "body_only" },
        { headers: { "X-API-Key": "secret123" } }
      );

      const result = await WebhookTriggerNode.run(ctx);
      expect(result.data).toBe("ok");
    });

    it("fails with wrong token", async () => {
      const ctx = webhookContext(
        { data: "ok" },
        { auth_mode: "header_token", auth_header_name: "X-API-Key", auth_header_value: "secret123", output_mode: "body_only" },
        { headers: { "X-API-Key": "wrong_token" } }
      );

      expect(WebhookTriggerNode.run(ctx)).rejects.toThrow("invalid token");
    });

    it("fails with missing token", async () => {
      const ctx = webhookContext(
        { data: "ok" },
        { auth_mode: "header_token", auth_header_name: "X-API-Key", auth_header_value: "secret123", output_mode: "body_only" },
        { headers: {} }
      );

      expect(WebhookTriggerNode.run(ctx)).rejects.toThrow("invalid token");
    });
  });

  describe("basic auth", () => {
    it("passes with correct credentials", async () => {
      const encoded = btoa("admin:password123");
      const ctx = webhookContext(
        { data: "secure" },
        { auth_mode: "basic_auth", basic_username: "admin", basic_password: "password123", output_mode: "body_only" },
        { headers: { Authorization: `Basic ${encoded}` } }
      );

      const result = await WebhookTriggerNode.run(ctx);
      expect(result.data).toBe("secure");
    });

    it("fails with wrong credentials", async () => {
      const encoded = btoa("admin:wrongpass");
      const ctx = webhookContext(
        { data: "secure" },
        { auth_mode: "basic_auth", basic_username: "admin", basic_password: "password123", output_mode: "body_only" },
        { headers: { Authorization: `Basic ${encoded}` } }
      );

      expect(WebhookTriggerNode.run(ctx)).rejects.toThrow("invalid credentials");
    });

    it("fails without auth header", async () => {
      const ctx = webhookContext(
        { data: "secure" },
        { auth_mode: "basic_auth", basic_username: "admin", basic_password: "password123", output_mode: "body_only" },
        { headers: {} }
      );

      expect(WebhookTriggerNode.run(ctx)).rejects.toThrow("missing Basic auth");
    });
  });

  describe("HMAC signature auth", () => {
    it("validates correct HMAC signature", async () => {
      const secret = "whsec_test_secret";
      const body = { event: "payment.completed", amount: 100 };
      const rawBody = JSON.stringify(body);

      // Compute HMAC SHA-256
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
      const hexSig = "sha256=" + Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      const ctx = webhookContext(
        body,
        {
          auth_mode: "hmac",
          hmac_secret: secret,
          hmac_header: "X-Signature",
          hmac_algorithm: "sha256",
          hmac_prefix: "sha256=",
          output_mode: "body_only",
        },
        { headers: { "X-Signature": hexSig } }
      );

      const result = await WebhookTriggerNode.run(ctx);
      expect(result.event).toBe("payment.completed");
    });

    it("fails with wrong signature", async () => {
      const ctx = webhookContext(
        { event: "test" },
        {
          auth_mode: "hmac",
          hmac_secret: "secret",
          hmac_header: "X-Signature",
          hmac_algorithm: "sha256",
          hmac_prefix: "sha256=",
          output_mode: "body_only",
        },
        { headers: { "X-Signature": "sha256=deadbeef" } }
      );

      expect(WebhookTriggerNode.run(ctx)).rejects.toThrow("signature mismatch");
    });

    it("fails with missing signature header", async () => {
      const ctx = webhookContext(
        { event: "test" },
        {
          auth_mode: "hmac",
          hmac_secret: "secret",
          hmac_header: "X-Signature",
          hmac_algorithm: "sha256",
          hmac_prefix: "sha256=",
          output_mode: "body_only",
        },
        { headers: {} }
      );

      expect(WebhookTriggerNode.run(ctx)).rejects.toThrow("missing");
    });
  });

  describe("lifecycle methods", () => {
    it("activate returns success", async () => {
      const result = await (WebhookTriggerNode as any).activate({}, { webhookUrl: "https://test.com" }, null);
      expect(result.activated).toBe(true);
    });

    it("deactivate returns success", async () => {
      const result = await (WebhookTriggerNode as any).deactivate({}, null);
      expect(result.deactivated).toBe(true);
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(WebhookTriggerNode.type).toBe("webhook_trigger");
      expect(WebhookTriggerNode.category).toBe("Triggers");
      expect((WebhookTriggerNode as any).is_trigger).toBe(true);
    });

    it("has auth and output parameters", () => {
      const authParam = WebhookTriggerNode.parameters.find((p) => p.name === "auth_mode");
      expect(authParam).toBeDefined();
      expect(authParam!.options).toHaveLength(6); // none, header_token, hmac, stripe, polar, basic_auth

      const outputParam = WebhookTriggerNode.parameters.find((p) => p.name === "output_mode");
      expect(outputParam).toBeDefined();
    });
  });
});
