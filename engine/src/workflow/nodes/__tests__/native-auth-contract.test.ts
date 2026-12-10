import { describe, expect, test } from "bun:test";
import { DypaiAuthNode } from "../dypai-auth";
import { generateCapabilityCatalog } from "../capabilityCatalog";

describe("native administrative provisioning contract", () => {
  test("discovery exposes required inputs and usable stable-ID output", () => {
    const catalog = generateCapabilityCatalog(new Map([["dypai_auth", DypaiAuthNode]]));
    const operation = catalog.groups.find(g => g.id === "dypai.auth")?.operations
      .find(op => op.operation === "createUser");
    expect(operation?.engine_binding).toMatchObject({ node_type: "dypai_auth", operation: "create_user" });
    expect(operation?.input_schema.required).toEqual(expect.arrayContaining([
      "email", "password", "name", "role", "idempotency_key",
    ]));
    const output = operation?.output_schema?.properties as Record<string, any>;
    expect(output.id).toEqual({ type: "string" });
    expect(output.user_id).toEqual({ type: "string" });
    expect(output.replayed).toEqual({ type: "boolean" });
  });

  test("missing creation inputs are reported before execution without revealing passwords", () => {
    const result = DypaiAuthNode.validate({ operation: "create_user", password: "never-log-this-password" });
    expect(result.map(r => r.detail).join(" ")).toContain("idempotency_key");
    expect(result.map(r => r.detail).join(" ")).toContain("Role");
    expect(JSON.stringify(result)).not.toContain("never-log-this-password");
    expect(DypaiAuthNode.validate({ operation: "create_user", email: "${input.email}",
      password: "${input.password}", name: "${input.name}", role: "viewer",
      idempotency_key: "${input.request_id}" })).toEqual([]);
  });
});
