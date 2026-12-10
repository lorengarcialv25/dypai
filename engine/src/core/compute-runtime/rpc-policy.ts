import type { ComputeCapabilityClaims } from "./capability-token";
import type { ComputeHelper } from "./budget-ledger";

const ALLOWED_OPS = Object.freeze({
  db: new Set(["query", "select", "insert", "update", "delete"]),
  http: new Set(["get", "post", "put", "patch", "delete"]),
  storage: new Set(["read", "list", "getUrl", "delete", "upload"]),
  dypai: new Set(["run"]),
} satisfies Record<ComputeHelper, Set<string>>);

export interface ComputeRpcAuthorization {
  helper: ComputeHelper;
  op: string;
  scope: "user" | "project" | "allowlist" | "invoke";
  allowedHosts?: string[];
}

export function authorizeComputeRpcCall(
  claims: ComputeCapabilityClaims,
  helper: ComputeHelper,
  op: string,
): ComputeRpcAuthorization {
  if (!ALLOWED_OPS[helper]?.has(op)) throw new Error(`Compute RPC operation denied: ${helper}.${op}`);

  if (helper === "db") {
    if (claims.capabilities.includes("db.project")) return { helper, op, scope: "project" };
    if (claims.capabilities.includes("db.user") && claims.userId) return { helper, op, scope: "user" };
    throw new Error("Compute RPC capability denied: db");
  }
  if (helper === "storage") {
    if (claims.capabilities.includes("storage.project")) return { helper, op, scope: "project" };
    if (claims.capabilities.includes("storage.user") && claims.userId) return { helper, op, scope: "user" };
    throw new Error("Compute RPC capability denied: storage");
  }
  if (helper === "http" && claims.capabilities.includes("http.allowlist")) {
    if (!claims.httpAllowedHosts.length) {
      throw new Error("Compute RPC http.allowlist requires a signed domain list");
    }
    return { helper, op, scope: "allowlist", allowedHosts: claims.httpAllowedHosts };
  }
  if (helper === "dypai" && claims.capabilities.includes("dypai.invoke")) {
    return { helper, op, scope: "invoke" };
  }
  throw new Error(`Compute RPC capability denied: ${helper}`);
}
