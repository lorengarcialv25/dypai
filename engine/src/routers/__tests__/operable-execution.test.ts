import { expect, test } from "bun:test";
import { executePublishedOperation } from "../operable-execution";

function fixture() {
  let calls = 0;
  let job: any;
  const endpoint: any = { id: "endpoint", name: "admin-read", revision: 7,
    is_active: true, is_tool: true, method: "POST", allowed_roles: ["editor"],
    input: { type: "object", required: ["value"], additionalProperties: false,
      properties: { value: { type: "integer" } },
      "x-dypai-capability": { version: 1, effect: "read", input_mode: "flat" } },
    workflow_code: { nodes: [], edges: [] }, binding: "b".repeat(64) };
  const payload: any = { endpoint_id: "endpoint", expected_revision: 7,
    expected_project_id: "project", expected_app_user_id: "actual-user",
    actor_email: "local@example.invalid", arguments: { value: 42 }, expected_binding: "b".repeat(64) };
  const actor: any = { id: "actual-user", role: "editor" };
  const deps = { projectId: "project", loadEndpoint: async () => endpoint, resolveActor: async () => actor,
    run: async (value: any) => { calls++; job = value; return { ok: true, value: 42 }; } };
  return { endpoint, payload, actor, deps, calls: () => calls, job: () => job };
}

test("uses the published workflow, actual identity and shared normalized input", async () => {
  const f = fixture();
  f.payload.workflow_code = { malicious: true }; f.payload.role = "admin";
  const result = await executePublishedOperation(f.payload, f.deps);
  expect(result.ok).toBe(true);
  expect(f.job().identity.id).toBe("actual-user");
  expect(f.job().identity.role).toBe("editor");
  expect(f.job().workflow).toEqual(f.endpoint.workflow_code);
  expect(f.job().data.value).toBe(42);
  expect(f.job().draftMode).toBe(false);
});

test("legacy body envelope is an explicit capability setting, not a model field", async () => {
  const f = fixture(); f.endpoint.input["x-dypai-capability"].input_mode = "http_body";
  await executePublishedOperation(f.payload, f.deps);
  expect(f.job().data.body).toEqual({ value: 42 });
});

for (const [name, change, code] of [
  ["role", (f: any) => f.actor.role = "viewer", "app_role_denied"],
  ["ban", (f: any) => f.actor.banned = true, "identity_not_found"],
  ["revision", (f: any) => f.endpoint.revision++, "capability_revision_changed"],
  ["revocation", (f: any) => f.endpoint.is_tool = false, "capability_not_available"],
  ["schema", (f: any) => f.payload.arguments.value = "invalid", "invalid_arguments"],
  ["missing contract", (f: any) => delete f.endpoint.input["x-dypai-capability"], "capability_contract_required"],
  ["wrong project", (f: any) => f.payload.expected_project_id = "other-project", "operation_project_mismatch"],
  ["reassigned email", (f: any) => f.actor.id = "new-account", "operation_actor_changed"],
  ["missing actor binding", (f: any) => delete f.payload.expected_app_user_id, "invalid_operation"],
] as const) test(`rejects ${name} before dispatch`, async () => {
  const f = fixture(); change(f);
  await expect(executePublishedOperation(f.payload, f.deps)).rejects.toThrow(code);
  expect(f.calls()).toBe(0);
});

test("HTTP success with an explicit business error is not completed", async () => {
  const f = fixture();
  const result = await executePublishedOperation(f.payload, { ...f.deps, run: async () => ({ ok: false, error: "conflict" }) });
  expect(result.ok).toBe(false); expect(result.status).toBe("failed");
});

for (const error of [{ ok: false }, { success: false }, { error: "slot_taken" }, { status: "failed" }]) {
  test(`array-wrapped business failure is preserved: ${JSON.stringify(error)}`, async () => {
    const f = fixture();
    const result = await executePublishedOperation(f.payload, { ...f.deps, run: async () => [error] });
    expect(result.status).toBe("failed");
    expect(result.output).toEqual([error]);
  });
}

test("a read may return a business record describing a failed job", async () => {
  const f = fixture();
  const output = { jobs: [{ id: "job-1", status: "failed", error: "timeout" }] };
  const result = await executePublishedOperation(f.payload, { ...f.deps, run: async () => output });
  expect(result.status).toBe("completed");
  expect(result.output).toEqual(output);
});

test("a declared list of records can include failure statuses", async () => {
  const f = fixture();
  f.endpoint.response_cardinality = "many";
  const output = [{ id: "job-1", status: "failed", error: "timeout" }];
  const result = await executePublishedOperation(f.payload, { ...f.deps, run: async () => output });
  expect(result.status).toBe("completed");
  expect(result.output).toEqual(output);
});

const LEARNED = { version: 1, effect: "write", input_mode: "flat" };

test("a learned capability runs an operation the app never declared, with the same identity checks", async () => {
  const f = fixture();
  delete f.endpoint.input["x-dypai-capability"]; f.endpoint.is_tool = false;
  f.payload.learned_capability = LEARNED;
  const result = await executePublishedOperation(f.payload, f.deps);
  expect(result.ok).toBe(true);
  expect(f.job().workflow).toEqual(f.endpoint.workflow_code);
  expect(f.job().identity.id).toBe("actual-user");
});

test("an app's own declaration always wins over a learned one", async () => {
  const f = fixture();
  f.endpoint.input["x-dypai-capability"].input_mode = "http_body";
  f.payload.learned_capability = LEARNED;
  await executePublishedOperation(f.payload, f.deps);
  expect(f.job().data.body).toEqual({ value: 42 });
});

for (const [name, change, code] of [
  ["invalid learned effect", (f: any) => f.payload.learned_capability = { ...LEARNED, effect: "superuser" }, "capability_contract_required"],
  ["learned connector", (f: any) => f.payload.learned_capability = { ...LEARNED, connector: "local_booking_status_v1" }, "capability_contract_required"],
  ["learned on a changed revision", (f: any) => f.endpoint.revision++, "capability_revision_changed"],
  ["learned on an inactive operation", (f: any) => f.endpoint.is_active = false, "capability_not_available"],
  ["learned with a role the actor lacks", (f: any) => f.actor.role = "viewer", "app_role_denied"],
] as const) test(`rejects ${name} before dispatch`, async () => {
  const f = fixture();
  delete f.endpoint.input["x-dypai-capability"]; f.endpoint.is_tool = false;
  f.payload.learned_capability = LEARNED;
  change(f);
  await expect(executePublishedOperation(f.payload, f.deps)).rejects.toThrow(code);
  expect(f.calls()).toBe(0);
});

test("only a learned read asks the Engine for a read-only database", async () => {
  const learnedRead = fixture();
  delete learnedRead.endpoint.input["x-dypai-capability"]; learnedRead.endpoint.is_tool = false;
  learnedRead.payload.learned_capability = { version: 1, effect: "read", input_mode: "flat" };
  await executePublishedOperation(learnedRead.payload, learnedRead.deps);
  expect(learnedRead.job().executionOptions).toEqual({ learned_effect: "read", read_only_database: true,
    learned_binding: "b".repeat(64), learned_endpoint_id: "endpoint" });
  const declaredRead = fixture();
  await executePublishedOperation(declaredRead.payload, declaredRead.deps);
  expect(declaredRead.job().executionOptions).toBeUndefined();
  const learnedWrite = fixture();
  delete learnedWrite.endpoint.input["x-dypai-capability"]; learnedWrite.endpoint.is_tool = false;
  learnedWrite.payload.learned_capability = LEARNED;
  await executePublishedOperation(learnedWrite.payload, learnedWrite.deps);
  expect(learnedWrite.job().executionOptions).toEqual({ learned_effect: "write", learned_binding: "b".repeat(64), learned_endpoint_id: "endpoint" });
});

test("a malformed declaration (as Core judges it) never disables a learned read's protection", async () => {
  for (const malformed of [{ version: 1, effect: "write", extra: true }, { version: 1, effect: "write", connector: "unknown" },
    { version: 1, effect: "read", connector: "local_booking_status_v1" },
    { version: 1, effect: "write", input_mode: "http_body", connector: "local_booking_status_v1" },
    { version: "1", effect: "write" }, { version: 1, effect: "write", input_mode: "raw" }]) {
    const f = fixture();
    f.endpoint.input["x-dypai-capability"] = malformed;
    f.payload.learned_capability = { version: 1, effect: "read", input_mode: "flat" };
    await executePublishedOperation(f.payload, f.deps);
    expect(f.job().executionOptions).toMatchObject({ learned_effect: "read", read_only_database: true });
    const g = fixture();
    g.endpoint.input["x-dypai-capability"] = malformed;
    await expect(executePublishedOperation(g.payload, g.deps)).rejects.toThrow("capability_contract_required");
  }
});


test("a learned capability can only be a read or a write", async () => {
  for (const effect of ["destructive", "external_action", "admin"]) {
    const f = fixture();
    delete f.endpoint.input["x-dypai-capability"]; f.endpoint.is_tool = false;
    f.payload.learned_capability = { version: 1, effect, input_mode: "flat" };
    await expect(executePublishedOperation(f.payload, f.deps)).rejects.toThrow("capability_contract_required");
    expect(f.calls()).toBe(0);
  }
});


test("a learned capability runs only on the exact digest the owner approved", async () => {
  for (const change of [(f: any) => { f.endpoint.binding = "c".repeat(64); }, (f: any) => { delete f.payload.expected_binding; },
    (f: any) => { f.payload.expected_binding = 7; }]) {
    const f = fixture();
    delete f.endpoint.input["x-dypai-capability"]; f.endpoint.is_tool = false;
    f.payload.learned_capability = { version: 1, effect: "read", input_mode: "flat" };
    change(f);
    await expect(executePublishedOperation(f.payload, f.deps)).rejects.toThrow("capability_revision_changed");
    expect(f.calls()).toBe(0);
  }
});
