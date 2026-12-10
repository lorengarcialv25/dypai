import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import jwt from "jsonwebtoken";
import { aiBillingOriginStorage, currentAIBillingOrigin } from "../ai-billing-origin";
import { requestConfigStorage } from "../db";
import { aiBillingOriginMiddleware } from "../../middleware/ai-billing-origin";
import { createServiceRoleToken } from "../security";

const secret = "billing-origin-test-project-secret-0123456789";
const token = (claims: Record<string, unknown>, signingSecret = secret) => jwt.sign(
  { role: "service_role", ...claims }, signingSecret, { algorithm: "HS256", expiresIn: 60 },
);

function app() {
  const app = new Hono();
  app.use("*", (_c, next) => requestConfigStorage.run({ jwt_secret: secret } as any, next));
  app.use("*", aiBillingOriginMiddleware);
  app.post("/run", async c => {
    // Workflow body and impersonation have no authority over billing provenance.
    await c.req.json();
    return c.json({ origin: currentAIBillingOrigin() ?? null });
  });
  return app;
}

describe("authenticated AI billing provenance", () => {
  it("accepts MCP provenance only from a project-signed service token", async () => {
    const response = await app().request("/run", {
      method: "POST", headers: { authorization: `Bearer ${token({ ai_billing_origin: "mcp" })}` },
      body: JSON.stringify({ draft_mode: false, ai_billing_origin: "vertical_included" }),
    });
    expect(await response.json()).toEqual({ origin: "mcp" });
    expect(currentAIBillingOrigin()).toBeUndefined();
  });

  it.each([
    undefined,
    token({ ai_billing_origin: "mcp" }, "another-project-secret"),
    token({ ai_billing_origin: "mcp", role: "authenticated" }),
    token({ ai_billing_origin: "vertical_included" }),
    token({}),
  ])("does not trust workflow data, another project, or an app-user token", async authorization => {
    const response = await app().request("/run", {
      method: "POST", headers: authorization ? { authorization: `Bearer ${authorization}` } : {},
      body: JSON.stringify({ ai_billing_origin: "mcp", currentUser: { ai_billing_origin: "mcp" } }),
    });
    expect(await response.json()).toEqual({ origin: null });
  });

  it("keeps nested async calls isolated from concurrent normal app requests", async () => {
    const [developer, customer] = await Promise.all([
      aiBillingOriginStorage.run("mcp", async () => {
        await Promise.resolve();
        return currentAIBillingOrigin();
      }),
      aiBillingOriginStorage.run(undefined, async () => {
        await Promise.resolve();
        return currentAIBillingOrigin();
      }),
    ]);
    expect(developer).toBe("mcp");
    expect(customer).toBeUndefined();
  });

  it("carries the origin in service tokens used by downstream engine calls", () => {
    requestConfigStorage.run({ jwt_secret: secret } as any, () => {
      const claims = aiBillingOriginStorage.run("mcp", () =>
        jwt.verify(createServiceRoleToken(), secret) as jwt.JwtPayload);
      expect(claims.ai_billing_origin).toBe("mcp");
      expect((jwt.verify(createServiceRoleToken(), secret) as jwt.JwtPayload).ai_billing_origin).toBeUndefined();
    });
  });
});
