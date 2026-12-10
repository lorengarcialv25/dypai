/**
 * Extract webhook auth configuration from workflow_code.
 * Prefers legacy webhook_trigger node parameters; falls back to
 * execution_config.triggers.webhook for flow-native .webhook() endpoints.
 */

export type WebhookAuthConfig = {
  auth_mode: string;
  credential_id?: string;
  /**
   * Credential referenced by NAME (git-first `.webhook({ credential: "..." })`).
   * The publish pipeline normally resolves this to `credential_id`, but if that
   * resolution didn't run (older publish path), the engine falls back to
   * resolving the name at runtime so signed deliveries still verify.
   */
  credential_name?: string;
  auth_header_name?: string;
  auth_header_value?: string;
  hmac_secret?: string;
  hmac_header?: string;
  hmac_algorithm?: string;
  hmac_prefix?: string;
  basic_username?: string;
  basic_password?: string;
};

function normalizeNodeType(value: unknown): string {
  return String(value || "").trim().toLowerCase().replace(/\./g, "_").replace(/-/g, "_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function authFromParameters(parameters: Record<string, unknown>): WebhookAuthConfig | null {
  const authMode = parameters.auth_mode;
  if (typeof authMode !== "string" || !authMode || authMode === "none") {
    return null;
  }

  return {
    auth_mode: authMode,
    ...(typeof parameters.credential_id === "string" ? { credential_id: parameters.credential_id } : {}),
    ...(typeof parameters.credential === "string" ? { credential_name: parameters.credential } : {}),
    ...(typeof parameters.auth_header_name === "string" ? { auth_header_name: parameters.auth_header_name } : {}),
    ...(typeof parameters.auth_header_value === "string" ? { auth_header_value: parameters.auth_header_value } : {}),
    ...(typeof parameters.hmac_secret === "string" ? { hmac_secret: parameters.hmac_secret } : {}),
    ...(typeof parameters.hmac_header === "string" ? { hmac_header: parameters.hmac_header } : {}),
    ...(typeof parameters.hmac_algorithm === "string" ? { hmac_algorithm: parameters.hmac_algorithm } : {}),
    ...(typeof parameters.hmac_prefix === "string" ? { hmac_prefix: parameters.hmac_prefix } : {}),
    ...(typeof parameters.basic_username === "string" ? { basic_username: parameters.basic_username } : {}),
    ...(typeof parameters.basic_password === "string" ? { basic_password: parameters.basic_password } : {}),
  };
}

function authFromExecutionConfig(webhookCfg: Record<string, unknown>): WebhookAuthConfig | null {
  const authMode = webhookCfg.auth_mode;
  if (typeof authMode !== "string" || !authMode || authMode === "none") {
    return null;
  }

  return {
    auth_mode: authMode,
    ...(typeof webhookCfg.credential_id === "string" ? { credential_id: webhookCfg.credential_id } : {}),
    ...(typeof webhookCfg.credential === "string" ? { credential_name: webhookCfg.credential } : {}),
    ...(typeof webhookCfg.auth_header_name === "string" ? { auth_header_name: webhookCfg.auth_header_name } : {}),
    ...(typeof webhookCfg.auth_header_value === "string" ? { auth_header_value: webhookCfg.auth_header_value } : {}),
    ...(typeof webhookCfg.hmac_secret === "string" ? { hmac_secret: webhookCfg.hmac_secret } : {}),
    ...(typeof webhookCfg.hmac_header === "string" ? { hmac_header: webhookCfg.hmac_header } : {}),
    ...(typeof webhookCfg.hmac_algorithm === "string" ? { hmac_algorithm: webhookCfg.hmac_algorithm } : {}),
    ...(typeof webhookCfg.hmac_prefix === "string" ? { hmac_prefix: webhookCfg.hmac_prefix } : {}),
    ...(typeof webhookCfg.basic_username === "string" ? { basic_username: webhookCfg.basic_username } : {}),
    ...(typeof webhookCfg.basic_password === "string" ? { basic_password: webhookCfg.basic_password } : {}),
  };
}

export function extractWebhookAuthConfig(workflowCode: unknown): WebhookAuthConfig | null {
  if (!isRecord(workflowCode)) {
    return null;
  }

  const nodes = workflowCode.nodes;
  if (Array.isArray(nodes)) {
    const triggerNode = nodes.find((node) => {
      if (!isRecord(node)) return false;
      const nodeType = node.node_type || node.type || node.function;
      return normalizeNodeType(nodeType) === "webhook_trigger";
    });
    if (isRecord(triggerNode?.parameters)) {
      const fromNode = authFromParameters(triggerNode.parameters);
      if (fromNode) return fromNode;
    }
  }

  const executionConfig = workflowCode.execution_config;
  if (!isRecord(executionConfig)) {
    return null;
  }
  const triggers = executionConfig.triggers;
  if (!isRecord(triggers)) {
    return null;
  }
  const webhookCfg = triggers.webhook;
  if (!isRecord(webhookCfg) || webhookCfg.enabled !== true) {
    return null;
  }

  return authFromExecutionConfig(webhookCfg);
}
