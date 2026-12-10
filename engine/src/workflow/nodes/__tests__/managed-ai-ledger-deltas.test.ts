import { expect, it, mock } from "bun:test";

let split = { monthly: 0, purchased: 0 };
let committed: any[] = [];
const db: any = async (parts: TemplateStringsArray, ...values: any[]) => {
  const sql = parts.join("?");
  if (sql.includes("to_regclass")) return [{ available: true }];
  if (sql.includes("FROM public.studio_credit_pricing")) return [];
  if (sql.includes("SELECT *") && sql.includes("platform_credit_events")) return [];
  if (sql.includes("INSERT INTO public.platform_credit_events")) return [{ id: "event" }];
  if (sql.includes("WITH current_balance")) return [{ previous_total: 20,
    monthly_deduct: split.monthly, purchased_deduct: split.purchased,
    monthly_credits: 10 - split.monthly, purchased_credits: 10 - split.purchased }];
  if (sql.includes("UPDATE public.platform_credit_events")) {
    committed = values;
    return [{ id: "event" }];
  }
  return [];
};
db.json = (x: unknown) => x;
db.begin = async (fn: any) => fn(db);
mock.module("postgres", () => ({ default: () => db }));
mock.module("../../../core/config", () => ({ getSettings: () => ({ CONFIG_DATABASE_URL: "postgres://isolated-test", AI_MANAGED_ENABLED: true }) }));
mock.module("../../../core/db", () => ({ requestConfigStorage: { getStore: () => ({ organization_id: "org", project_id: "project", subscription_plan: "max" }) } }));
mock.module("../../../core/redis", () => ({ redisClient: { getClient: () => null } }));
mock.module("../../../core/current-project", () => ({ isDraftMode: () => false, currentProjectId: () => "project", currentProjectJwtSecret: () => "test", currentJwtSecret: () => "test", currentEncryptionKey: () => "test", currentStorageServiceRoleKey: () => "test", currentProjectApiKey: () => "test", currentEngineBaseUrl: () => "http://test" }));
const { recordManagedAIUsage } = await import("../ai/managed");

for (const [monthly, purchased] of [[0.01, 0], [0, 0.01], [0.004, 0.006]]) {
  it(`records signed ledger deltas matching the debit (${monthly} monthly, ${purchased} purchased)`, async () => {
    split = { monthly, purchased };
    const result = await recordManagedAIUsage({ provider: "openrouter", model: "test/model", generationId: "gen",
      inputTokens: 1, outputTokens: 1, totalTokens: 2, openrouterCostUsd: 0.00034, creditsOverride: 0.01, outputMode: "text",
      ctx: { step: { id: "ai" }, context: { currentUser: { execution_id: "test", vertical_ai_enforced: true } } } as any });
    expect(result?.ai_credits_charged).toBe(0.01);
    expect(committed[1]).toBeCloseTo(-monthly, 6);
    expect(committed[2]).toBeCloseTo(-purchased, 6);
    expect(committed[1] + committed[2]).toBeCloseTo(-result!.ai_credits_charged, 6);
    expect(committed[3]).toBeCloseTo(19.99, 6);
  });
}
