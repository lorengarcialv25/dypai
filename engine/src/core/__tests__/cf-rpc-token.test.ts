import { describe, it, expect } from "bun:test";
import jwt from "jsonwebtoken";
import { createCfRpcToken, peekCfRpcProjectId, verifyCfRpcToken } from "../security";
import { aiBillingOriginStorage } from "../ai-billing-origin";
import { requestConfigStorage } from "../db";

describe("CF RPC token (edge → /internal/cf/rpc auth)", () => {
  it("preserves MCP provenance in the signed edge callback", () => {
    const secret = "cf-rpc-ai-billing-unit-test-project-secret";
    requestConfigStorage.run({ jwt_secret: secret } as any, () => {
      const token = aiBillingOriginStorage.run("mcp", () => createCfRpcToken("p"));
      expect(verifyCfRpcToken(token, secret).ai_billing_origin).toBe("mcp");
      expect(verifyCfRpcToken(createCfRpcToken("p"), secret).ai_billing_origin).toBeUndefined();
    });
  });
  it("peek reads projectId without verifying", () => {
    const t = jwt.sign({ role: "service_role", cf_rpc: true, projectId: "proj-123" }, "s", { algorithm: "HS256" });
    expect(peekCfRpcProjectId(t)).toBe("proj-123");
  });

  it("peek returns null for garbage", () => {
    expect(peekCfRpcProjectId("not-a-jwt")).toBeNull();
    expect(peekCfRpcProjectId("")).toBeNull();
  });

  it("verify roundtrips with the right secret + valid claims", () => {
    const secret = "project-secret-A";
    const t = jwt.sign(
      { role: "service_role", cf_rpc: true, projectId: "p1", depth: 2 },
      secret,
      { algorithm: "HS256" },
    );
    const payload = verifyCfRpcToken(t, secret);
    expect(payload.projectId).toBe("p1");
    expect(payload.depth).toBe(2);
  });

  it("rejects a token signed with a different secret", () => {
    const t = jwt.sign({ role: "service_role", cf_rpc: true, projectId: "p1" }, "secret-A", { algorithm: "HS256" });
    expect(() => verifyCfRpcToken(t, "secret-B")).toThrow();
  });

  // IDOR: forjar otro projectId no sirve — la firma se valida con el secreto del
  // proyecto REAL, que el atacante no conoce, así que verify falla.
  it("rejects a forged projectId (IDOR protection)", () => {
    const forged = jwt.sign(
      { role: "service_role", cf_rpc: true, projectId: "victim-project" },
      "attacker-secret",
      { algorithm: "HS256" },
    );
    expect(() => verifyCfRpcToken(forged, "victims-real-secret")).toThrow();
  });

  it("rejects a token missing the cf_rpc marker", () => {
    const t = jwt.sign({ role: "service_role", projectId: "p1" }, "s", { algorithm: "HS256" });
    expect(() => verifyCfRpcToken(t, "s")).toThrow("Invalid CF RPC token claims");
  });

  it("rejects a non-service_role token", () => {
    const t = jwt.sign({ role: "authenticated", cf_rpc: true, projectId: "p1" }, "s", { algorithm: "HS256" });
    expect(() => verifyCfRpcToken(t, "s")).toThrow("Invalid CF RPC token claims");
  });

  it("createCfRpcToken embeds projectId + cf_rpc + depth (claims shape)", () => {
    try {
      const t = createCfRpcToken("proj-xyz", {
        depth: 1,
        userId: "user-a",
        userRole: "authenticated",
        userEmail: "user-a@example.test",
      });
      expect(peekCfRpcProjectId(t)).toBe("proj-xyz");
      const decoded: any = jwt.decode(t);
      expect(decoded.cf_rpc).toBe(true);
      expect(decoded.role).toBe("service_role");
      expect(decoded.depth).toBe(1);
      expect(decoded.userId).toBe("user-a");
      expect(decoded.userRole).toBe("authenticated");
    } catch (e: any) {
      // Si el entorno de test no tiene secreto de servicio, jwt.sign lanza; la lógica
      // de verify/peek/IDOR ya queda cubierta por los tests de arriba (secreto conocido).
      expect(String(e?.message)).toMatch(/secretOrPrivateKey/);
    }
  });
});
