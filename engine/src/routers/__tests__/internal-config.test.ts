import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import jwt from "jsonwebtoken";
import { createInternalConfigRouter } from "../internal-config";
import { getSettings } from "../../core/config";
import { requestConfigStorage, requestDraftModeStorage, requestProjectIdStorage } from "../../core/db";

const settings = getSettings(), originalId = settings.PROJECT_ID;
const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
const secrets: Record<string, string> = { [a]: "test-project-a-secret", [b]: "test-project-b-secret" };
const sign = (id: string, claims = {}) => jwt.sign({ role: "service_role", ...claims }, secrets[id]!, { algorithm: "HS256", expiresIn: "5m" });
let mutations: any[], reads: string[];
const router = createInternalConfigRouter({
  getProjectConfig: async id => { reads.push(id);return secrets[id] ? { project_id: id, jwt_secret: secrets[id] } as any : null; },
  invalidateProjectConfig: async id => { mutations.push(["config", id, requestConfigStorage.getStore()?.project_id]); },
  invalidateEndpointCache: async (name, mode, id) => { mutations.push(["endpoints", id, mode, requestProjectIdStorage.getStore()]); },
  invalidateWorkflowCache: async () => { mutations.push(["workflow", requestProjectIdStorage.getStore(), requestDraftModeStorage.getStore()]); },
});
const call = (body: unknown, token?: string, headers = {}) => router.request("http://engine/invalidate", {
  method: "POST", headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body),
});
beforeEach(() => { settings.PROJECT_ID = "pool";mutations = [];reads = []; });
afterEach(() => { settings.PROJECT_ID = originalId; });

describe("internal config target-scoped authorization", () => {
  it("reconstructs project context without middleware and clears live plus draft", async () => {
    expect((await call({ project_id: a }, sign(a))).status).toBe(200);
    expect(mutations).toEqual([["config", a, a], ["endpoints", a, "all", a], ["workflow", a, false], ["workflow", a, true]]);
    expect(requestConfigStorage.getStore()).toBeUndefined();
  });
  it("rejects A token targeting B even with A header, hostname and ambient context", async () => {
    const response = await requestConfigStorage.run({ project_id: a, jwt_secret: secrets[a] } as any, () => call({ project_id: b }, sign(a), { "X-Project-ID": a, host: `${a}.dypai.dev` }));
    expect(response.status).toBe(401);expect(mutations).toEqual([]);
  });
  it("isolates simultaneous project invalidations", async () => {
    const responses = await Promise.all([call({ project_id: a }, sign(a)), call({ project_id: b }, sign(b))]);
    expect(responses.map(x => x.status)).toEqual([200, 200]);
    for (const row of mutations.filter(x => x[0] === "config")) expect(row[1]).toBe(row[2]);
  });
  it("rejects missing token without loading project secrets", async () => {
    expect((await call({ project_id: a })).status).toBe(401);expect(reads).toEqual([]);expect(mutations).toEqual([]);
  });
  it("rejects wrong role, invalid signature, expired and unknown project tokens", async () => {
    for (const token of [sign(a, { role: "authenticated" }), "invalid", jwt.sign({ role: "service_role", exp: 1 }, secrets[a]!)]) {
      expect((await call({ project_id: a }, token)).status).toBe(401);
    }
    expect((await call({ project_id: "absent" }, sign(a))).status).toBe(401);expect(mutations).toEqual([]);
  });
  it("rejects malformed, glob-bearing and oversized targets", async () => {
    for (const project_id of ["", "*", "p:other*", "a".repeat(129)]) expect((await call({ project_id }, sign(a))).status).toBe(400);
    expect((await call({ project_id: a, padding: "x".repeat(1500) }, sign(a))).status).toBe(413);
    expect(reads).toEqual([]);expect(mutations).toEqual([]);
  });
  it("does not resolve arbitrary control DB targets in dedicated mode", async () => {
    settings.PROJECT_ID = a;
    const response = await requestConfigStorage.run({ project_id: a, jwt_secret: secrets[a] } as any, () => call({ project_id: b }, sign(a)));
    expect(response.status).toBe(403);expect(reads).toEqual([]);expect(mutations).toEqual([]);
  });
  it("preserves dedicated same-project service-role authorization", async () => {
    settings.PROJECT_ID = a;
    const response = await requestConfigStorage.run({ project_id: a, jwt_secret: secrets[a] } as any, () => call({ project_id: a }, sign(a)));
    expect(response.status).toBe(200);expect(reads).toEqual([]);expect(mutations).toHaveLength(4);
  });
});
