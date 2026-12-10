export interface ComputeRuntimeLabConfig {
  enabled: boolean;
  baseUrl: string;
  controlToken: string;
  rpcUrl: string;
  jitEnabled: boolean;
  deployTimeoutMs: number;
  invokeTimeoutMs: number;
}

const bool = (value: string | undefined) => value?.trim().toLowerCase() === "true";
const positiveInt = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export function loadComputeRuntimeLabConfig(
  env: Record<string, string | undefined> = process.env,
): ComputeRuntimeLabConfig {
  const enabled = bool(env.DYPAI_COMPUTE_LAB_ENABLED);
  const baseUrl = (env.DYPAI_COMPUTE_LAB_URL || "http://127.0.0.1:9998").replace(/\/+$/, "");
  const controlToken = env.DYPAI_COMPUTE_LAB_TOKEN || "";
  const rpcUrl = (env.DYPAI_COMPUTE_RPC_URL || "").trim();
  if (enabled && controlToken.length < 32) {
    throw new Error("DYPAI_COMPUTE_LAB_TOKEN must contain at least 32 characters when the lab is enabled");
  }
  if (rpcUrl) new URL(rpcUrl);
  return {
    enabled,
    baseUrl,
    controlToken,
    rpcUrl,
    jitEnabled: bool(env.DYPAI_COMPUTE_LAB_JIT_ENABLED),
    deployTimeoutMs: positiveInt(env.DYPAI_COMPUTE_LAB_DEPLOY_TIMEOUT_MS, 15_000),
    invokeTimeoutMs: positiveInt(env.DYPAI_COMPUTE_LAB_INVOKE_TIMEOUT_MS, 30_000),
  };
}
