import { describe, expect, test } from "bun:test";
import { extractWebhookAuthConfig } from "../webhook-auth-config";

describe("extractWebhookAuthConfig", () => {
  test("reads auth from legacy webhook_trigger node", () => {
    const config = extractWebhookAuthConfig({
      nodes: [{
        node_type: "webhook_trigger",
        parameters: {
          auth_mode: "stripe",
          credential_id: "cred-123",
        },
      }],
    });

    expect(config).toEqual({
      auth_mode: "stripe",
      credential_id: "cred-123",
    });
  });

  test("falls back to execution_config.triggers.webhook for flow-native webhooks", () => {
    const config = extractWebhookAuthConfig({
      nodes: [],
      execution_config: {
        triggers: {
          webhook: {
            enabled: true,
            provider: "stripe",
            auth_mode: "stripe",
            credential_id: "cred-456",
          },
        },
      },
    });

    expect(config).toEqual({
      auth_mode: "stripe",
      credential_id: "cred-456",
    });
  });

  test("prefers webhook_trigger node over execution_config", () => {
    const config = extractWebhookAuthConfig({
      nodes: [{
        node_type: "webhook_trigger",
        parameters: { auth_mode: "hmac", hmac_secret: "node-secret" },
      }],
      execution_config: {
        triggers: {
          webhook: {
            enabled: true,
            auth_mode: "stripe",
            credential_id: "cred-456",
          },
        },
      },
    });

    expect(config?.auth_mode).toBe("hmac");
    expect(config?.hmac_secret).toBe("node-secret");
  });

  test("captures credential NAME when publish left it unresolved (flow-native)", () => {
    // Real case: the publish pipeline did not resolve the credential
    // name to credential_id, so the compiled config carries `credential` (name)
    // only. The engine must surface it so it can resolve the secret at runtime.
    const config = extractWebhookAuthConfig({
      nodes: [],
      execution_config: {
        triggers: {
          webhook: {
            path: "stripe-webhook",
            event: "checkout.session.completed",
            enabled: true,
            provider: "stripe",
            auth_mode: "stripe",
            credential: "Shop Stripe Webhook",
          },
        },
      },
    });

    expect(config?.auth_mode).toBe("stripe");
    expect(config?.credential_id).toBeUndefined();
    expect(config?.credential_name).toBe("Shop Stripe Webhook");
  });

  test("captures credential NAME from legacy webhook_trigger node too", () => {
    const config = extractWebhookAuthConfig({
      nodes: [{
        node_type: "webhook_trigger",
        parameters: { auth_mode: "stripe", credential: "My Stripe" },
      }],
    });

    expect(config?.credential_name).toBe("My Stripe");
  });

  test("returns null when webhook is enabled without auth", () => {
    expect(extractWebhookAuthConfig({
      nodes: [],
      execution_config: {
        triggers: {
          webhook: { enabled: true, provider: "stripe" },
        },
      },
    })).toBeNull();
  });
});
