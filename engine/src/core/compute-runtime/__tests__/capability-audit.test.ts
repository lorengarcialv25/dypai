import { describe, expect, it } from "bun:test";
import { auditComputeCapabilities } from "../capability-audit";

describe("compute capability audit", () => {
  it("requires an explicit DB scope for direct helper access", () => {
    expect(auditComputeCapabilities("async function main(data, { db }) { return db.query('select 1'); }", []))
      .toEqual({ helpers: ["db"], missing: ["db"], httpLiteralHosts: [], dynamicHttpCalls: false, referencedSecrets: [], dynamicSecretAccess: false });
    expect(auditComputeCapabilities("async function main(data, { db }) { return db.query('select 1'); }", ["db.project"]))
      .toEqual({ helpers: ["db"], missing: [], httpLiteralHosts: [], dynamicHttpCalls: false, referencedSecrets: [], dynamicSecretAccess: false });
  });

  it("does not treat comments or unused wrapper arguments as helper access", () => {
    const source = `
      async function main({ db, http, storage, dypai }) {
        // db.query is handled by the previous workflow node
        return { ok: true };
      }
    `;
    expect(auditComputeCapabilities(source, [])).toEqual({ helpers: [], missing: [], httpLiteralHosts: [], dynamicHttpCalls: false, referencedSecrets: [], dynamicSecretAccess: false });
  });

  it("detects ctx helper access", () => {
    expect(auditComputeCapabilities("async function main(data, ctx) { return ctx.storage.read('b', 'p'); }", []))
      .toEqual({ helpers: ["storage"], missing: ["storage"], httpLiteralHosts: [], dynamicHttpCalls: false, referencedSecrets: [], dynamicSecretAccess: false });
    expect(auditComputeCapabilities("async function main(ctx) { const sec = ctx.secrets || {}; return sec.API_TOKEN; }", []))
      .toEqual({ helpers: ["secrets"], missing: ["secrets"], httpLiteralHosts: [], dynamicHttpCalls: false, referencedSecrets: ["API_TOKEN"], dynamicSecretAccess: false });
  });

  it("extracts literal HTTP hosts and marks dynamic URLs", () => {
    expect(auditComputeCapabilities(
      "async function main(data, { http }) { await http.get('https://api.example.com/v1'); return http.get(data.url); }",
      ["http.allowlist"],
    )).toEqual({
      helpers: ["http"],
      missing: [],
      httpLiteralHosts: ["api.example.com"],
      dynamicHttpCalls: true,
      referencedSecrets: [],
      dynamicSecretAccess: false,
    });
  });

  it("follows comma-separated aliases for HTTP hosts and secret names", () => {
    const source = `
      async function main(data, ctx) {
        const input = ctx.input || {}, dbx = ctx.db, httpx = ctx.http, sec = ctx.secrets || {};
        await dbx.query("SELECT 1");
        await httpx.post("https://api.amazon.com/auth/o2/token", sec.CLIENT_ID);
        await httpx.post(input.baseUrl + "/reports", sec["CLIENT_SECRET"]);
      }
    `;
    expect(auditComputeCapabilities(source, [])).toEqual({
      helpers: ["db", "http", "secrets"],
      missing: ["db", "http", "secrets"],
      httpLiteralHosts: ["api.amazon.com"],
      dynamicHttpCalls: true,
      referencedSecrets: ["CLIENT_ID", "CLIENT_SECRET"],
      dynamicSecretAccess: false,
    });
  });

  it("tracks destructured aliases and fails closed on dynamic secret keys", () => {
    const staticSource = `
      async function main(data, { http: client, secrets: vault }) {
        const { API_TOKEN: token, REGION } = vault;
        return client.get("https://api.example.com/" + REGION, { token });
      }
    `;
    expect(auditComputeCapabilities(staticSource, [])).toMatchObject({
      helpers: ["http", "secrets"],
      httpLiteralHosts: [],
      dynamicHttpCalls: true,
      referencedSecrets: ["API_TOKEN", "REGION"],
      dynamicSecretAccess: false,
    });

    expect(auditComputeCapabilities(
      "async function main(data, ctx) { const sec = ctx.secrets; return sec[data.key]; }",
      ["secrets.read"],
    )).toMatchObject({
      helpers: ["secrets"],
      missing: [],
      referencedSecrets: [],
      dynamicSecretAccess: true,
    });
  });

  it("does not confuse guarded secret values with the secrets helper", () => {
    const source = `
      async function main(data, { secrets }) {
        const apiKey = secrets && secrets.RESEND_API_KEY;
        const appUrl = secrets && secrets.PUBLIC_APP_URL;
        return { apiKey: apiKey.trim(), appUrl: appUrl.replace(/\\/$/, "") };
      }
    `;
    expect(auditComputeCapabilities(source, ["secrets.read"])).toMatchObject({
      helpers: ["secrets"],
      missing: [],
      referencedSecrets: ["PUBLIC_APP_URL", "RESEND_API_KEY"],
      dynamicSecretAccess: false,
    });
  });
});
