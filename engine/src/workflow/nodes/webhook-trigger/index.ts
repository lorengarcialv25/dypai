import { defineNode } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";
import type { Sql } from "postgres";
import { decryptData } from "../../../core/encryption";
import { timingSafeEqualStr } from "../../../core/security";

// ─── Node Definition ─────────────────────────────────────────────

export const WebhookTriggerNode = defineNode({
  type: "webhook_trigger",
  displayName: "Webhook Trigger",
  description: "Trigger a workflow from any external HTTP request. Receives data from POST requests to /api/v0/webhooks/:name.",
  icon: "lucide:webhook",
  color: "#f59e0b",
  version: "0.0.1",
  category: "Triggers",
  is_trigger: true,

  parameters: [
    {
      name: "response_mode",
      displayName: "Response Mode",
      type: "options",
      default: "last_node",
      options: [
        { name: "Last Node Output", value: "last_node", description: "Return the output of the last node in the workflow." },
        { name: "Immediately", value: "immediate", description: "Respond immediately with a confirmation, then process in background." },
        { name: "Custom", value: "custom", description: "Return a custom static response." },
      ],
      visibility: "both",
    },
    {
      name: "custom_response",
      displayName: "Custom Response",
      type: "json",
      typeOptions: { widget: "json_editor" },
      default: '{ "status": "received" }',
      displayOptions: { show: { response_mode: ["custom"] } },
      visibility: "both",
    },

    // ── Authentication ──
    {
      name: "auth_mode",
      displayName: "Authentication",
      type: "options",
      default: "none",
      options: [
        { name: "None", value: "none", description: "No authentication required." },
        { name: "Header Token", value: "header_token", description: "Validate a token in a specific header." },
        { name: "HMAC Signature", value: "hmac", description: "Validate HMAC signature (GitHub, etc.)." },
        { name: "Stripe", value: "stripe", description: "Validate Stripe webhook signatures (Stripe-Signature header)." },
        { name: "Polar", value: "polar", description: "Validate Polar webhook signatures (Standard Webhooks — webhook-signature header)." },
        { name: "Basic Auth", value: "basic_auth", description: "HTTP Basic Authentication." },
      ],
      visibility: "both",
    },

    // Header token auth
    {
      name: "auth_header_name",
      displayName: "Header Name",
      type: "string",
      default: "X-API-Key",
      displayOptions: { show: { auth_mode: ["header_token"] } },
      visibility: "both",
    },
    {
      name: "auth_header_value",
      displayName: "Expected Token",
      type: "string",
      description: "The token value that must match.",
      displayOptions: { show: { auth_mode: ["header_token"] } },
      visibility: "both",
    },

    // Stripe auth — credential-based
    {
      name: "credential_id",
      displayName: "Stripe Webhook Credential",
      type: "credentialsSelect",
      credentialType: "stripe_webhook",
      description: "Select a credential with your Stripe webhook signing secret (whsec_...).",
      displayOptions: { show: { auth_mode: ["stripe"] } },
      visibility: "both",
    },

    // Polar auth — credential-based
    {
      name: "credential_id",
      displayName: "Polar Webhook Credential",
      type: "credentialsSelect",
      credentialType: "polar_webhook",
      description: "Select a credential with your Polar webhook signing secret.",
      displayOptions: { show: { auth_mode: ["polar"] } },
      visibility: "both",
    },

    // HMAC auth
    {
      name: "hmac_secret",
      displayName: "HMAC Secret",
      type: "string",
      description: "Secret key for HMAC signature verification.",
      displayOptions: { show: { auth_mode: ["hmac"] } },
      visibility: "both",
    },
    {
      name: "hmac_header",
      displayName: "Signature Header",
      type: "string",
      default: "X-Hub-Signature-256",
      description: "Header containing the HMAC signature (e.g., X-Hub-Signature-256 for GitHub).",
      displayOptions: { show: { auth_mode: ["hmac"] } },
      visibility: "both",
    },
    {
      name: "hmac_algorithm",
      displayName: "Algorithm",
      type: "options",
      default: "sha256",
      options: [
        { name: "SHA-256", value: "sha256" },
        { name: "SHA-1", value: "sha1" },
        { name: "SHA-512", value: "sha512" },
      ],
      displayOptions: { show: { auth_mode: ["hmac"] } },
      visibility: "both",
    },
    {
      name: "hmac_prefix",
      displayName: "Signature Prefix",
      type: "string",
      default: "sha256=",
      description: "Prefix before the hex signature (e.g., 'sha256=' for GitHub).",
      displayOptions: { show: { auth_mode: ["hmac"] } },
      visibility: "both",
    },

    // Basic auth
    {
      name: "basic_username",
      displayName: "Username",
      type: "string",
      displayOptions: { show: { auth_mode: ["basic_auth"] } },
      visibility: "both",
    },
    {
      name: "basic_password",
      displayName: "Password",
      type: "string",
      displayOptions: { show: { auth_mode: ["basic_auth"] } },
      visibility: "both",
    },

    // ── Output format ──
    {
      name: "output_mode",
      displayName: "Output",
      type: "options",
      default: "body_only",
      options: [
        { name: "Body Only", value: "body_only", description: "Pass only the request body to the next node." },
        { name: "Full Request", value: "full", description: "Include headers, method, webhook name, and body." },
      ],
      visibility: "both",
    },
  ],

  // ── Validation ───────────────────────────────────────────────────
  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { auth_mode } = params;

    // ── header_token: requiere valor esperado ─────────────────────────────────
    if (auth_mode === "header_token") {
      const value = params.auth_header_value;
      const hasPlaceholder = typeof value === "string" && value.includes("${");
      if (!value && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'Expected Token' es obligatorio cuando auth_mode=header_token.",
        });
      }
    }

    // ── stripe: requiere credential_id o hmac_secret (backward compat) ────────
    if (auth_mode === "stripe") {
      const credId = params.credential_id;
      const secret = params.hmac_secret;
      const hasPlaceholder = typeof secret === "string" && secret.includes("${");
      if (!credId && !secret && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "Select a Stripe Webhook credential, or provide an inline secret. Create one in Dashboard → Credentials → Stripe Webhook.",
        });
      }
    }

    // ── hmac: requiere secret ─────────────────────────────────────────────────
    if (auth_mode === "hmac") {
      const secret = params.hmac_secret;
      const hasPlaceholder = typeof secret === "string" && secret.includes("${");
      if (!secret && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'HMAC Secret' es obligatorio cuando auth_mode=hmac.",
        });
      }
    }

    // ── polar: requiere credential ────────────────────────────────────────────
    if (auth_mode === "polar") {
      if (!params.credential_id) {
        issues.push({
          error: "parameter_missing",
          detail: "Select a Polar Webhook credential. Create one in Dashboard → Credentials → Polar Webhook Secret.",
        });
      }
    }

    // ── basic_auth: requiere username Y password ──────────────────────────────
    if (auth_mode === "basic_auth") {
      const user = params.basic_username;
      const pass = params.basic_password;
      const userHasPlaceholder = typeof user === "string" && user.includes("${");
      const passHasPlaceholder = typeof pass === "string" && pass.includes("${");
      if (!user && !userHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Username' es obligatorio cuando auth_mode=basic_auth." });
      }
      if (!pass && !passHasPlaceholder) {
        issues.push({ error: "parameter_missing", detail: "'Password' es obligatorio cuando auth_mode=basic_auth." });
      }
    }

    return issues;
  },

  // ── Activate: webhook trigger doesn't need external registration ──
  // The webhook is registered in system.webhooks via the admin API.
  // Unlike Telegram, there's no external service to notify.
  activate: async (_input: any, _context: { webhookUrl: string }, _sql: Sql) => {
    // No-op for generic webhooks — they're managed via the system.webhooks table
    return { activated: true };
  },

  deactivate: async (_input: any, _sql: Sql) => {
    // No-op for generic webhooks
    return { deactivated: true };
  },

  // ── Run: process incoming webhook data ──
  run: async (ctx: NodeExecutionContext) => {
    const webhookData = ctx.context.initialData || {};
    const { auth_mode, output_mode } = ctx.input;
    const webhookMeta = webhookData.__webhook__ || {};
    const authAlreadyValidated = webhookMeta.auth_validated === true;

    // ── Authentication ──
    if (auth_mode && auth_mode !== "none" && !authAlreadyValidated) {
      const headers: Record<string, string> = webhookMeta.headers || {};
      const getHeader = (name: string) =>
        headers[name] || headers[name.toLowerCase()] || "";

      switch (auth_mode) {
        case "header_token": {
          const headerName = ctx.input.auth_header_name || "X-API-Key";
          const expected = decryptData(ctx.input.auth_header_value || null) || ctx.input.auth_header_value;
          const actual = getHeader(headerName);
          if (!expected || actual !== expected) {
            throw new Error("Webhook authentication failed: invalid token.");
          }
          break;
        }

        case "stripe": {
          // Prefer credential, fall back to inline hmac_secret (backward compat)
          const secret = ctx.credentials?.signingSecret
            || decryptData(ctx.input.hmac_secret || null)
            || ctx.input.hmac_secret;
          if (!secret) throw new Error("Stripe webhook secret is required. Select a stripe_webhook credential.");

          const stripeSig = getHeader("Stripe-Signature") || getHeader("stripe-signature");
          if (!stripeSig) throw new Error("Webhook authentication failed: missing Stripe-Signature header.");

          const sigParts: Record<string, string> = {};
          for (const item of stripeSig.split(",")) {
            const [k, ...rest] = item.split("=");
            if (k && rest.length) sigParts[k.trim()] = rest.join("=");
          }

          const timestamp = sigParts.t;
          const receivedSig = sigParts.v1;
          if (!timestamp || !receivedSig) throw new Error("Webhook authentication failed: invalid Stripe-Signature format.");

          const age = Math.abs(Date.now() / 1000 - parseInt(timestamp));
          if (age > 300) throw new Error("Webhook authentication failed: Stripe timestamp too old.");

          const { body, __webhook__, ...payload } = webhookData;
          const rawBody = JSON.stringify(body || payload);
          const signedPayload = `${timestamp}.${rawBody}`;
          const encoder = new TextEncoder();
          const key = await crypto.subtle.importKey(
            "raw", encoder.encode(secret),
            { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
          );
          const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload));
          const expectedSig = Array.from(new Uint8Array(sig))
            .map((b) => b.toString(16).padStart(2, "0")).join("");

          if (receivedSig.length !== expectedSig.length || receivedSig !== expectedSig) {
            throw new Error("Webhook authentication failed: Stripe signature mismatch.");
          }
          break;
        }

        case "polar": {
          // Standard Webhooks spec (https://www.standardwebhooks.com)
          // Signed payload: "{webhook-id}\n{webhook-timestamp}\n{body}"
          // Signature: HMAC-SHA256 of signed payload, base64-encoded
          // Header: webhook-signature = "v1,{base64sig} v1,{base64sig2} ..."
          const secret = ctx.credentials?.secret;
          if (!secret) throw new Error("Polar webhook secret is required. Select a polar_webhook credential.");

          const msgId = getHeader("webhook-id");
          const msgTimestamp = getHeader("webhook-timestamp");
          const sigHeader = getHeader("webhook-signature");

          if (!msgId) throw new Error("Webhook authentication failed: missing webhook-id header.");
          if (!msgTimestamp) throw new Error("Webhook authentication failed: missing webhook-timestamp header.");
          if (!sigHeader) throw new Error("Webhook authentication failed: missing webhook-signature header.");

          // Timestamp tolerance: ±5 minutes
          const age = Math.abs(Date.now() / 1000 - parseInt(msgTimestamp));
          if (age > 300) throw new Error("Webhook authentication failed: Polar timestamp too old.");

          const { body, __webhook__, ...payload } = webhookData;
          const rawBody = JSON.stringify(body || payload);
          const signedPayload = `${msgId}\n${msgTimestamp}\n${rawBody}`;

          // Secret may be prefixed with "whsec_" — strip it, then base64-decode
          const secretB64 = secret.startsWith("whsec_") ? secret.slice(6) : secret;
          const secretBytes = Uint8Array.from(atob(secretB64), (c) => c.charCodeAt(0));

          const encoder = new TextEncoder();
          const key = await crypto.subtle.importKey(
            "raw", secretBytes,
            { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
          );
          const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload));
          const expectedSig = btoa(String.fromCharCode(...new Uint8Array(sig)));

          // sigHeader may contain multiple space-separated "v1,<sig>" entries
          const signatures = sigHeader.split(" ")
            .filter((s) => s.startsWith("v1,"))
            .map((s) => s.slice(3));

          const valid = signatures.some((s) => timingSafeEqualStr(s, expectedSig));
          if (!valid) throw new Error("Webhook authentication failed: Polar signature mismatch.");
          break;
        }

        case "hmac": {
          const secret = decryptData(ctx.input.hmac_secret || null) || ctx.input.hmac_secret;
          const sigHeader = ctx.input.hmac_header || "X-Hub-Signature-256";
          const algorithm = ctx.input.hmac_algorithm || "sha256";
          const prefix = ctx.input.hmac_prefix || "sha256=";

          if (!secret) throw new Error("HMAC secret is required for signature verification.");

          const receivedSig = getHeader(sigHeader);
          if (!receivedSig) throw new Error(`Webhook authentication failed: missing ${sigHeader} header.`);

          // Compute expected signature
          const { body, __webhook__, ...payload } = webhookData;
          const rawBody = JSON.stringify(body || payload);

          const encoder = new TextEncoder();
          const key = await crypto.subtle.importKey(
            "raw",
            encoder.encode(secret),
            { name: "HMAC", hash: `SHA-${algorithm.replace("sha", "")}` },
            false,
            ["sign"]
          );
          const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
          const expectedSig = prefix + Array.from(new Uint8Array(sig))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");

          // Timing-safe comparison
          if (receivedSig.length !== expectedSig.length || receivedSig !== expectedSig) {
            throw new Error("Webhook authentication failed: HMAC signature mismatch.");
          }
          break;
        }

        case "basic_auth": {
          const authHeader = getHeader("Authorization");
          if (!authHeader?.startsWith("Basic ")) {
            throw new Error("Webhook authentication failed: missing Basic auth header.");
          }
          const decoded = atob(authHeader.slice(6));
          const [user, pass] = decoded.split(":");
          const expectedPassword = decryptData(ctx.input.basic_password || null) || ctx.input.basic_password;
          if (user !== ctx.input.basic_username || pass !== expectedPassword) {
            throw new Error("Webhook authentication failed: invalid credentials.");
          }
          break;
        }
      }
    }

    // ── Build output ──
    const { __webhook__, ...bodyData } = webhookData;

    if (output_mode === "full") {
      return {
        body: bodyData,
        headers: webhookMeta.headers || {},
        method: webhookMeta.method || "POST",
        webhook_name: webhookMeta.name || "",
      };
    }

    // body_only (default)
    return bodyData;
  },
});
