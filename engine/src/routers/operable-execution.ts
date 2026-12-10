/** Published endpoint execution. No caller-provided workflow, roles or user id. */
import { validateAgainstInputSchema, buildEnforcedEndpointInput } from "../core/inputValidation";
import { checkJwtEndpointRoleAccess } from "../core/rbac";
import { getEndpointExecutableWorkflow } from "../core/workflow-executable";
import { normalizePublicResponse } from "../core/responseContract";
import { buildTriggerIdentity } from "../workflow/execution-identity";

const CONTRACT_KEYS = new Set(["version", "effect", "input_mode", "connector"]);

/** Same acceptance as Core's Capability model (extra fields forbidden, strict values). */
function validContract(contract: any) {
  return Boolean(contract) && typeof contract === "object" && !Array.isArray(contract)
    && Object.keys(contract).every((key) => CONTRACT_KEYS.has(key)) && contract.version === 1
    && ["read", "write", "external_action", "destructive", "admin"].includes(contract.effect)
    && [undefined, "flat", "http_body"].includes(contract.input_mode)
    && [undefined, null, "local_booking_status_v1"].includes(contract.connector)
    // As Core: a connector only exists for a flat write.
    && (contract.connector == null || (contract.effect === "write" && (contract.input_mode ?? "flat") === "flat"));
}

export class OperableError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

export async function executePublishedOperation(payload: any, deps: {
  projectId: string;
  loadEndpoint: (id: string) => Promise<any>;
  resolveActor: (email: string) => Promise<any>;
  run: (job: any) => Promise<any>;
}) {
  if (!payload || typeof payload.endpoint_id !== "string" || typeof payload.actor_email !== "string"
      || !payload.actor_email.trim() || typeof payload.expected_app_user_id !== "string"
      || !payload.expected_app_user_id) throw new OperableError("invalid_operation", 422);
  if (payload.expected_project_id !== deps.projectId) throw new OperableError("operation_project_mismatch", 403);
  const endpoint = await deps.loadEndpoint(payload.endpoint_id);
  // Core may send a capability its owner approved for an operation the app
  // never declared (a Mate "learned" it). It is bound to this exact revision
  // and never overrides a contract the app declares itself.
  const learned = payload.learned_capability;
  if (!endpoint?.is_active || (!endpoint?.is_tool && learned === undefined)) throw new OperableError("capability_not_available", 404);
  if (endpoint.revision !== payload.expected_revision) throw new OperableError("capability_revision_changed", 409);
  // A learned capability is bound to the full PostgreSQL digest the owner approved
  // (operation + database logic), checked before choosing the contract or workflow.
  if (learned !== undefined && (typeof payload.expected_binding !== "string" || endpoint.binding !== payload.expected_binding)) {
    throw new OperableError("capability_revision_changed", 409);
  }
  const schema = typeof endpoint.input === "string" ? JSON.parse(endpoint.input) : endpoint.input;
  const declared = schema?.["x-dypai-capability"];
  const contract = endpoint.is_tool && validContract(declared) ? declared : learned;
  if (!validContract(contract) || (contract === learned && ("connector" in contract || !["read", "write"].includes(contract.effect)))) {
    throw new OperableError("capability_contract_required", 422);
  }
  const actor = await deps.resolveActor(payload.actor_email);
  if (!actor?.id || actor.role === "service_role" || actor.banned) throw new OperableError("identity_not_found", 403);
  if (String(actor.id) !== payload.expected_app_user_id) throw new OperableError("operation_actor_changed", 403);
  if (!checkJwtEndpointRoleAccess(endpoint.allowed_roles, actor).allowed) throw new OperableError("app_role_denied", 403);
  const args = payload.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)
      || ["__trigger__", "current_user", "impersonated_user"].some(k => k in args)) throw new OperableError("invalid_arguments", 422);
  const validation = validateAgainstInputSchema(schema, args);
  if (!validation.ok) throw new OperableError("invalid_arguments", 422);
  const normalized = validation.normalized || args;
  const data = buildEnforcedEndpointInput({}, normalized, schema, {
    type: "dybot", method: endpoint.method, endpoint_name: endpoint.name,
  });
  if (contract.input_mode === "http_body") data.body = { ...normalized };
  // A learned capability is enforced at run time too: a node guard for its effect and,
  // for a read, the database itself (READ ONLY), not only Core's static analysis.
  const learnedRun = contract === learned
    ? { executionOptions: { learned_effect: contract.effect, learned_binding: payload.expected_binding, learned_endpoint_id: String(endpoint.id),
        ...(contract.effect === "read" ? { read_only_database: true } : {}) } }
    : {};
  const output = await deps.run({
    endpointName: endpoint.name, workflowId: String(endpoint.id),
    ...learnedRun,
    workflow: getEndpointExecutableWorkflow(endpoint), data,
    identity: buildTriggerIdentity({ base: actor, artifactEndpointId: endpoint.name,
      endpointName: endpoint.name, triggerSource: "dybot", workflowId: String(endpoint.id) }),
    projectId: deps.projectId, draftMode: false, priority: 1,
  });
  // Never infer success from HTTP 200 alone. Preserve explicit business failure.
  const value = normalizePublicResponse(output, endpoint);
  // Inspect response envelopes and direct array entries, not nested business
  // records (a record may legitimately describe a failed payment or job).
  const envelopes = Array.isArray(value)
    ? endpoint.response_cardinality === "many" && contract.effect === "read" ? [] : value
    : [value];
  if (envelopes.some(item => item && typeof item === "object" && (item.ok === false || item.success === false
      || item.error || item.status === "failed"))) {
    return { ok: false, status: "failed", error: "business_failure", output: value };
  }
  return { ok: true, status: "completed", output: value, identity: { app_user_id: actor.id, role: actor.role } };
}
