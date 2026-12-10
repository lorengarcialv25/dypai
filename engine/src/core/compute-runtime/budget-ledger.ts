import { createHash } from "node:crypto";
import type { ComputeCapabilityClaims } from "./capability-token";

export type ComputeHelper = "db" | "http" | "storage" | "dypai";

export interface ComputeBudgetResult {
  allowed: boolean;
  used: number;
  limit: number;
  remaining: number;
}

export interface ComputeBudgetLedger {
  consume(claims: ComputeCapabilityClaims, helper: ComputeHelper): Promise<ComputeBudgetResult>;
}

const scopeKey = (claims: ComputeCapabilityClaims, helper: ComputeHelper) => {
  const scope = createHash("sha256")
    .update(`${claims.projectId}:${claims.invocationId}`)
    .digest("hex")
    .slice(0, 40);
  return `compute_budget:${scope}:${helper}`;
};

/** Lab/test implementation. Production must use a shared atomic ledger. */
export class InMemoryComputeBudgetLedger implements ComputeBudgetLedger {
  private readonly counts = new Map<string, number>();

  async consume(claims: ComputeCapabilityClaims, helper: ComputeHelper): Promise<ComputeBudgetResult> {
    const limit = claims.budgets[helper];
    const key = scopeKey(claims, helper);
    const usedBefore = this.counts.get(key) || 0;
    if (limit <= 0 || usedBefore >= limit) {
      return { allowed: false, used: usedBefore, limit, remaining: 0 };
    }
    const used = usedBefore + 1;
    this.counts.set(key, used);
    return { allowed: true, used, limit, remaining: Math.max(0, limit - used) };
  }
}

interface RedisEvalClient {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

const CONSUME_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
if limit <= 0 then return {0, 0, limit} end
local current = tonumber(redis.call('GET', key) or '0')
if current >= limit then return {0, current, limit} end
current = redis.call('INCR', key)
if current == 1 then redis.call('EXPIRE', key, ttl) end
return {1, current, limit}
`;

/**
 * Shared atomic production implementation. Redis errors intentionally bubble:
 * invocation budgets are a security boundary and therefore fail closed.
 */
export class RedisComputeBudgetLedger implements ComputeBudgetLedger {
  constructor(private readonly redis: RedisEvalClient, private readonly minimumTtlSeconds = 30) {}

  async consume(claims: ComputeCapabilityClaims, helper: ComputeHelper): Promise<ComputeBudgetResult> {
    const limit = claims.budgets[helper];
    const now = Math.floor(Date.now() / 1000);
    const ttl = Math.max(this.minimumTtlSeconds, claims.exp - now + 30);
    const raw = await this.redis.eval(CONSUME_LUA, 1, scopeKey(claims, helper), limit, ttl) as unknown;
    if (!Array.isArray(raw) || raw.length < 3) throw new Error("Invalid Redis compute budget response");
    const allowed = Number(raw[0]) === 1;
    const used = Number(raw[1]) || 0;
    return { allowed, used, limit, remaining: Math.max(0, limit - used) };
  }
}

