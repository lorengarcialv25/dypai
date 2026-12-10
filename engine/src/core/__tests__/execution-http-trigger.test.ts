import { beforeEach, describe, expect, mock, test } from "bun:test";

let endpoint: any;
const decode = mock(async () => ({ sub: "buyer", role: "authenticated" }));
mock.module("../cache", () => ({ getCachedEndpoint: async () => endpoint, setCachedEndpoint: async () => {} }));
mock.module("../db", () => ({ sql: () => { throw new Error("Unexpected database read"); } }));
mock.module("../security", () => ({ validateToken: async () => ({}), decodeToken: decode,
  isServiceRoleToken: (value: string) => value === "Bearer service-key" }));
mock.module("../workflow-executable", () => ({ ensureEndpointExecutable: (e: any) => e, enrichEndpointWithExecutable: (e: any) => e }));
mock.module("../logger", () => ({ logger: { debug() {}, error() {} } }));
mock.module("../config", () => ({ getSettings: () => ({}) }));
mock.module("../current-project", () => ({ currentProjectApiKey: () => "project-key", isDraftMode: () => false }));
mock.module("../project-config", () => ({ isPoolMode: () => false }));
mock.module("../draft-overlay", () => ({ resolveEndpointByNameOrIdWithDrafts: async () => endpoint, resolveEndpointByWebhookPathWithDrafts: async () => endpoint }));
const { getExecutionContext } = await import("../execution");
const request = (headers: Record<string, string> = {}) => ({ req: { header: (name: string) => headers[name] } } as any);

beforeEach(() => {
  decode.mockClear();
  endpoint = { id: "endpoint", name: "paid-webhook", is_active: true,
    execution_config: { triggers: { http_api: { enabled: false, auth_mode: "jwt" }, webhook: { enabled: true } } } };
});

describe("HTTP trigger admission", () => {
  for (const [mode, headers] of [
    ["public", {}], ["jwt", { Authorization: "Bearer buyer-jwt" }],
    ["api_key", { "X-API-KEY": "project-key" }], ["service_role", { Authorization: "Bearer service-key" }],
  ] as const) {
    test(`disabled HTTP trigger refuses ${mode} before authentication`, async () => {
      endpoint.execution_config.triggers.http_api.auth_mode = mode;
      await expect(getExecutionContext(request(headers), "paid-webhook")).rejects.toThrow("Recurso de ejecución no encontrado");
      expect(decode).not.toHaveBeenCalled();
    });
  }
  test("enabled HTTP JWT endpoint still accepts its buyer", async () => {
    endpoint.execution_config.triggers.http_api.enabled = true;
    const result = await getExecutionContext(request({ Authorization: "Bearer buyer-jwt" }), "purchase-history");
    expect(result.auth_method).toBe("jwt"); expect(result.identity.id).toBe("buyer");
  });
  test("legacy public endpoint without an enabled field keeps its auth contract", async () => {
    endpoint.execution_config.triggers.http_api = { auth_mode: "public" };
    expect((await getExecutionContext(request(), "legacy-public")).auth_method).toBe("public");
  });
  test("disabled HTTP does not prevent the dedicated webhook route resolving its workflow", async () => {
    const result = await getExecutionContext(request(), undefined, "paid-webhook");
    expect(result.trigger_type).toBe("webhook"); expect(result.identity.id).toBe("webhook");
  });
});
