// Webhook verify-mode guard (flow-native and YAML webhooks).
//
// Since dypai-engine PR #170 (2026-11-13) the engine resolves the referenced
// credential (id, then name) for EVERY verify mode: stripe, polar,
// header_token, hmac and basic_auth. Before that only stripe worked and the
// others rejected every inbound request with 401, so this guard blocked them.
//
// What can still produce a webhook that can never be called is caught here at
// push time: an unknown mode, a mode without its credential, an HMAC algorithm
// the receiver rejects, or basic_auth without a username.

import type { WorkflowIR } from "@dypai-ai/workflow-core";
import type { BackendDiagnostic } from "./types";

// Verify modes the engine enforces (routers/webhooks.ts validateWebhookAuth).
const ENGINE_ENFORCED_VERIFY_MODES = new Set(["none", "stripe", "polar", "header_token", "hmac", "basic_auth"]);
// Same allowlist as the engine's HMAC_HASH_BY_ALGORITHM.
const HMAC_ALGORITHMS = new Set(["sha1", "sha256", "sha512"]);

function diagnostic(endpoint: string, file: string, message: string, fix_hint: string): BackendDiagnostic {
  return { severity: "error", rule: "webhook_verify_mode_unsupported", endpoint, file, message, fix_hint };
}

export function validateWorkflowWebhookVerify(
  workflow: WorkflowIR | undefined | null,
  endpoint: string,
  file: string,
): BackendDiagnostic[] {
  const trigger = workflow?.trigger;
  if (!trigger || trigger.type !== "webhook") return [];

  const verify = trigger.verify as Record<string, unknown> | undefined;
  if (!verify) return [];

  const mode = String(verify.mode || "");
  if (!ENGINE_ENFORCED_VERIFY_MODES.has(mode)) {
    return [
      diagnostic(
        endpoint,
        file,
        `Webhook verify mode '${mode}' is not supported by the engine. This endpoint ` +
          `would reject every inbound request with 401.`,
        `Use one of: ${[...ENGINE_ENFORCED_VERIFY_MODES].join(", ")}.`,
      ),
    ];
  }
  if (mode === "none") return [];

  const credential = typeof verify.credential === "string" ? verify.credential.trim() : "";
  if (!credential) {
    return [
      diagnostic(
        endpoint,
        file,
        `Webhook verify mode '${mode}' needs a credential with the signing secret; ` +
          `without it every inbound request is rejected with 401.`,
        `Add .webhook({ verify: { mode: '${mode}', credential: 'NAME' } }) and create ` +
          `that credential (a project secret works) with the provider's secret.`,
      ),
    ];
  }

  if (mode === "hmac" && verify.algorithm !== undefined && !HMAC_ALGORITHMS.has(String(verify.algorithm).toLowerCase())) {
    return [
      diagnostic(
        endpoint,
        file,
        `HMAC algorithm '${String(verify.algorithm)}' is not accepted by the engine ` +
          `(sha1, sha256, sha512); every signed request would be rejected.`,
        `Use algorithm 'sha256' (Meta, GitHub, Shopify) or remove it to default to sha256.`,
      ),
    ];
  }

  if (mode === "basic_auth" && !(typeof verify.username === "string" && verify.username.trim())) {
    return [
      diagnostic(
        endpoint,
        file,
        `basic_auth webhook verify needs a username; the engine compares it on every request.`,
        `Add username to .webhook({ verify: { mode: 'basic_auth', credential, username } }).`,
      ),
    ];
  }

  return [];
}
