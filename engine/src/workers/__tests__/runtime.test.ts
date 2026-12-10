import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { WorkerPayload } from "../protocol";
import { aiBillingOriginStorage, currentAIBillingOrigin } from "../../core/ai-billing-origin";

let mockIsPoolMode: ReturnType<typeof mock>;
let mockGetProjectConfig: ReturnType<typeof mock>;
let mockGetProjectDb: ReturnType<typeof mock>;
let mockRequestProjectIdRun: ReturnType<typeof mock>;
let mockRequestConfigRun: ReturnType<typeof mock>;
let mockRequestDraftModeRun: ReturnType<typeof mock>;
let mockRequestSqlRun: ReturnType<typeof mock>;
let mockExecuteWorkflow: ReturnType<typeof mock>;
let mockSql: ReturnType<typeof mock>;
const currentScheduleRow = () => ({ project_id: "proj_1", endpoint_id: "22222222-2222-4222-8222-222222222222", is_active: true, endpoint_active: true, endpoint_name: "test-endpoint", version: 1, cron_expression: "0 * * * *", timezone: "UTC", payload: {}, workflow_code: { nodes: [], edges: [] } });

const mockProjectConfig = {
  project_id: "proj_1",
  organization_id: "org_1",
  database_url: "postgres://project-db",
  encryption_key: "enc",
  jwt_secret: "jwt",
  project_api_key: "api",
  storage_service_role_key: "storage",
  engine_base_url: "https://proj_1.dypai.dev",
  limit_storage_gb: 1,
  js_code_max_timeout_ms: 5000,
  js_code_max_db_calls: 20,
  js_code_max_http_calls: 20,
  js_code_max_storage_calls: 20,
  js_code_max_dypai_calls: 10,
  rate_limit_rps: 10,
  max_concurrency: 5,
  workflow_timeout_seconds: 60,
  plan_priority: 1,
  max_endpoints: 100,
  subscription_plan: "pro",
  ai_managed_enabled: true,
  ai_monthly_included_usd: 10,
  ai_monthly_hard_limit_usd: 100,
  ai_markup_rate: 0.15,
  ai_rate_limit_rpm: 60,
  ai_max_output_tokens: 4096,
  ai_enabled_models: ["openai/gpt-5.6-luna"] as string[],
  ai_model_aliases: {
    cheap: "openai/gpt-5-nano",
    fast: "openai/gpt-5.6-luna",
    balanced: "x-ai/grok-4.5",
    smart: "anthropic/claude-sonnet-5",
  },
  async_execution_enabled: true,
  sync_response_with_workers: false,
  worker_concurrency: 4,
  allow_public_signup: true,
  require_email_verification: true,
  send_verification_on_signup: true,
  password_min_length: 8,
  session_duration_seconds: 3600,
  auth_redirect_url: "",
  email_provider: "resend",
  resend_api_key: "",
  smtp_host: "",
  smtp_port: "",
  smtp_user: "",
  smtp_pass: "",
  smtp_admin_email: "",
  smtp_sender_name: "",
  subject_verification: "",
  subject_password_reset: "",
  subject_email_change: "",
  subject_magic_link: "",
} as const;

mock.module("../../core/project-config", () => {
  mockIsPoolMode = mock(() => false);
  mockGetProjectConfig = mock(async () => mockProjectConfig);
  return {
    isPoolMode: mockIsPoolMode,
    getProjectConfig: mockGetProjectConfig,
  };
});

mock.module("../../core/project-db", () => {
  mockGetProjectDb = mock(() => ({ tag: "project-sql" }));
  return {
    getProjectDb: mockGetProjectDb,
  };
});

mock.module("../../core/db", () => {
  mockRequestProjectIdRun = mock((_projectId: string, fn: () => unknown) => fn());
  mockRequestConfigRun = mock((_config: unknown, fn: () => unknown) => fn());
  mockRequestDraftModeRun = mock((_draftMode: boolean, fn: () => unknown) => fn());
  mockRequestSqlRun = mock((_sql: unknown, fn: () => unknown) => fn());
  mockSql = mock((strings: TemplateStringsArray) => {
    const query = strings.join(" ");
    if (query.includes("FROM system.schedules s JOIN")) {
      return Promise.resolve([currentScheduleRow()]);
    }
    if (query.includes("INSERT INTO system.schedule_runs")) {
      return Promise.resolve([{ id: "11111111-1111-4111-8111-111111111111" }]);
    }
    return Promise.resolve([]);
  });

	  return {
	    requestProjectIdStorage: { run: mockRequestProjectIdRun, getStore: mock(() => undefined) },
	    requestConfigStorage: { run: mockRequestConfigRun, getStore: mock(() => undefined) },
	    requestDraftModeStorage: { run: mockRequestDraftModeRun, getStore: mock(() => undefined) },
	    requestSqlStorage: { run: mockRequestSqlRun, getStore: mock(() => undefined) },
	    sql: mockSql,
	  };
	});

// Se declara FUERA de la fábrica: `disarmOrphanSchedule` importa ../queue de
// forma dinámica, así que la fábrica no corre hasta el primer desarme y la
// variable seguiría sin asignar en los beforeEach.
const mockRemoveRepeatable = mock(async () => ({ removed: true }));

mock.module("../queue", () => ({
  removeScheduleRepeatableJob: mockRemoveRepeatable,
}));

mock.module("../../workflow/orchestrator", () => {
  mockExecuteWorkflow = mock(async () => ({ ok: true }));
  return {
    orchestrator: {
      executeWorkflow: mockExecuteWorkflow,
    },
  };
});

const { prepareWorkerPayload, withWorkerRuntime, executeWorkerPayload } = await import("../runtime");

function buildPayload(overrides: Partial<WorkerPayload> = {}): WorkerPayload {
  const result = {
    endpointName: "test-endpoint",
    workflow: { nodes: [], edges: [] },
    workflowId: "wf_1",
    data: { hello: "world" },
    identity: { id: "user_1", role: "authenticated" },
    projectId: "proj_1",
    executionOptions: { debug: true, stop_at_node: "node_1" },
    ...overrides,
  };
  if (result.data?.__trigger__?.source === "schedule") {
    result.data.__trigger__ = { cron_expression: "0 * * * *", timezone: "UTC", ...result.data.__trigger__ };
  }
  return result;
}

describe("worker runtime", () => {
  beforeEach(() => {
    mockIsPoolMode.mockReset();
    mockIsPoolMode.mockReturnValue(false);
    mockGetProjectConfig.mockReset();
    mockGetProjectConfig.mockResolvedValue(mockProjectConfig);
    mockGetProjectDb.mockReset();
    mockGetProjectDb.mockReturnValue({ tag: "project-sql" });
    mockRequestProjectIdRun.mockReset();
    mockRequestProjectIdRun.mockImplementation((_projectId: string, fn: () => unknown) => fn());
    mockRequestConfigRun.mockReset();
    mockRequestConfigRun.mockImplementation((_config: unknown, fn: () => unknown) => fn());
    mockRequestDraftModeRun.mockReset();
    mockRequestDraftModeRun.mockImplementation((_draftMode: boolean, fn: () => unknown) => fn());
    mockRequestSqlRun.mockReset();
    mockRequestSqlRun.mockImplementation((_sql: unknown, fn: () => unknown) => fn());
    mockSql.mockReset();
    mockSql.mockImplementation((strings: TemplateStringsArray) => {
      const query = strings.join(" ");
      if (query.includes("FROM system.schedules s JOIN")) {
        return Promise.resolve([currentScheduleRow()]);
      }
      if (query.includes("INSERT INTO system.schedule_runs")) {
        return Promise.resolve([{ id: "11111111-1111-4111-8111-111111111111" }]);
      }
      return Promise.resolve([]);
    });
    (mockSql as any).begin = (fn: any) => fn(mockSql);
    mockExecuteWorkflow.mockReset();
    mockExecuteWorkflow.mockResolvedValue({ ok: true });
  });

  it("returns the original payload outside pool mode", async () => {
    const payload = buildPayload({ executionOptions: undefined });

    const result = await prepareWorkerPayload(payload);

    expect(result).toBe(payload);
    expect(mockGetProjectConfig).not.toHaveBeenCalled();
  });

  it("enriches worker payload with project config and database url in pool mode", async () => {
    mockIsPoolMode.mockReturnValue(true);
    const payload = buildPayload({
      projectConfig: undefined,
      projectDatabaseUrl: undefined,
    });

    const result = await prepareWorkerPayload(payload);

    expect(mockGetProjectConfig).toHaveBeenCalledWith("proj_1");
    expect(result.projectConfig).toEqual(mockProjectConfig);
    expect(result.projectDatabaseUrl).toBe("postgres://project-db");
  });

  it("runs worker code inside project-scoped runtime in pool mode", async () => {
    mockIsPoolMode.mockReturnValue(true);
    const payload = buildPayload();

    const result = await withWorkerRuntime(payload, async (preparedPayload) => ({
      projectId: preparedPayload.projectId,
      dbUrl: preparedPayload.projectDatabaseUrl,
    }));

    expect(result).toEqual({
      projectId: "proj_1",
      dbUrl: "postgres://project-db",
    });
    expect(mockGetProjectDb).toHaveBeenCalledWith("proj_1", "postgres://project-db", "org_1");
    expect(mockRequestProjectIdRun).toHaveBeenCalledTimes(1);
    expect(mockRequestConfigRun).toHaveBeenCalledTimes(1);
    expect(mockRequestDraftModeRun).toHaveBeenCalledWith(false, expect.any(Function));
    expect(mockRequestSqlRun).toHaveBeenCalledTimes(1);
  });

  it("preserves draft mode inside the worker runtime in pool mode", async () => {
    mockIsPoolMode.mockReturnValue(true);
    const payload = buildPayload({ draftMode: true });

    await withWorkerRuntime(payload, async () => ({ ok: true }));

    expect(mockRequestDraftModeRun).toHaveBeenCalledWith(true, expect.any(Function));
  });

  it.each([true, false])("retains MCP billing across serialized workers (pool=%s)", async poolMode => {
    mockIsPoolMode.mockReturnValue(poolMode);
    const queued = await aiBillingOriginStorage.run("mcp", () => prepareWorkerPayload(buildPayload()));
    expect(queued.aiBillingOrigin).toBe("mcp");
    const serialized = JSON.parse(JSON.stringify(queued));
    expect(await withWorkerRuntime(serialized, async () => currentAIBillingOrigin())).toBe("mcp");
    expect(currentAIBillingOrigin()).toBeUndefined();
    expect(await withWorkerRuntime(buildPayload({ executionOptions: undefined }), async () => currentAIBillingOrigin())).toBeUndefined();
  });

  it("charges old MCP/debug clients even when they explicitly resolve live endpoints", async () => {
    const payload = buildPayload({ draftMode: false, executionOptions: { debug: true } });
    expect(await withWorkerRuntime(payload, async () => currentAIBillingOrigin())).toBe("debug");
  });

  it("does not accept billing provenance from workflow inputs or impersonated users", async () => {
    const payload = buildPayload({
      data: { aiBillingOrigin: "mcp" }, identity: { id: "app-user", aiBillingOrigin: "mcp" }, executionOptions: undefined,
    });
    expect((await prepareWorkerPayload(payload)).aiBillingOrigin).toBeUndefined();
  });

  it("executes workflows through the shared runtime helper", async () => {
    mockIsPoolMode.mockReturnValue(true);
    const payload = buildPayload();

    await executeWorkerPayload(payload);

    expect(mockExecuteWorkflow).toHaveBeenCalledWith(
      payload.workflow,
      payload.data,
      payload.identity,
      payload.projectId,
      payload.workflowId,
      payload.executionOptions
    );
  });

  it("records schedule run history for scheduled worker payloads", async () => {
    mockIsPoolMode.mockReturnValue(true);
    const payload = buildPayload({
      workflowId: "22222222-2222-4222-8222-222222222222",
      data: {
        __trigger__: {
          source: "schedule",
          schedule_id: "33333333-3333-4333-8333-333333333333",
        },
      },
    });

    await executeWorkerPayload(payload, { jobId: "bull-job-1" });

    expect(mockSql.mock.calls.some((call: any) => call[0].join(" ").includes("INSERT INTO system.schedule_runs"))).toBe(true);
    expect(mockExecuteWorkflow).toHaveBeenCalledWith(
      payload.workflow,
      payload.data,
      expect.objectContaining({
        execution_id: expect.any(String),
      }),
      payload.projectId,
      payload.workflowId,
      payload.executionOptions
    );
  });

  /**
   * DYP-266: cuando el flow declaró `.expect(...)` y la respuesta no lo
   * cumple, la fila de `schedule_runs` guarda el motivo estructurado
   * (`reason_code`, `error_detail`) además del mensaje. Sin DDL en este
   * camino: las columnas llegan por el inicializador y el backfill; si faltan,
   * la fila se cierra igual (legacy) y se avisa en el log.
   */
  it("persists reason_code and error_detail when the flow's expectations fail, without any DDL", async () => {
    mockIsPoolMode.mockReturnValue(true);
    const { ExpectationFailedError } = await import("../../workflow/expectations");
    (mockSql as any).json = (value: unknown) => ({ __json: value });
    const expectResult = {
      passed: false,
      evaluated: 1,
      failures: [{ id: "queue_drained", message: "Reports still pending", reason: "predicate_false" as const }],
    };
    mockExecuteWorkflow.mockRejectedValue(new ExpectationFailedError(expectResult));
    const payload = buildPayload({
      workflowId: "22222222-2222-4222-8222-222222222222",
      data: {
        __trigger__: {
          source: "schedule",
          schedule_id: "33333333-3333-4333-8333-333333333333",
        },
      },
    });

    await expect(executeWorkerPayload(payload, { jobId: "bull-job-2" })).rejects.toThrow("Reports still pending");

    const queries = mockSql.mock.calls.map((call) => (call as any[])[0].join(" "));
    expect(queries.some((q) => /ALTER TABLE/i.test(q))).toBe(false);
    const failedUpdate = mockSql.mock.calls.find((call) => (call as any[])[0].join(" ").includes("reason_code ="));
    expect(failedUpdate).toBeDefined();
    const values = (failedUpdate as any[]).slice(1);
    expect(values).toContain("Expectation 'queue_drained' failed: Reports still pending");
    expect(values).toContain("expect_failed");
    expect(values).toContainEqual({ __json: { expect_result: expectResult } });
    expect(queries.filter((q) => q.includes("SET status = 'failed'"))).toHaveLength(1);
  });

  it("persists a child's cause without assigning expect_failed to the parent", async () => {
    mockIsPoolMode.mockReturnValue(true);
    (mockSql as any).json = (value: unknown) => ({ __json: value });
    const cause = { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: { passed: false, evaluated: 1, failures: [] } };
    mockExecuteWorkflow.mockRejectedValue(Object.assign(new Error("child timeout"), { name: "CodeSandboxError", cause }));
    const payload = buildPayload({
      workflowId: "22222222-2222-4222-8222-222222222222",
      data: { __trigger__: { source: "schedule", schedule_id: "33333333-3333-4333-8333-333333333333" } },
    });
    await expect(executeWorkerPayload(payload, { jobId: "child-failure" })).rejects.toThrow("child timeout");
    const update = mockSql.mock.calls.find((call) => (call as any[])[0].join(" ").includes("reason_code ="));
    expect(update).toBeDefined();
    expect((update as any[]).slice(1)).toContain(null);
    expect((update as any[]).slice(1)).toContainEqual({ __json: { cause } });
    expect((update as any[]).slice(1)).not.toContain("expect_failed");
  });

  it("closes the row with the legacy update when the project database lacks the columns (42703)", async () => {
    mockIsPoolMode.mockReturnValue(true);
    const { ExpectationFailedError } = await import("../../workflow/expectations");
    (mockSql as any).json = (value: unknown) => ({ __json: value });
    mockSql.mockImplementation((strings: TemplateStringsArray) => {
      const query = strings.join(" ");
      if (query.includes("FROM system.schedules s JOIN")) return Promise.resolve([currentScheduleRow()]);
      if (query.includes("INSERT INTO system.schedule_runs")) return Promise.resolve([{ id: "11111111-1111-4111-8111-111111111111" }]);
      if (query.includes("reason_code =")) return Promise.reject(Object.assign(new Error('column "reason_code" does not exist'), { code: "42703" }));
      return Promise.resolve([]);
    });
    mockExecuteWorkflow.mockRejectedValue(new ExpectationFailedError({
      passed: false, evaluated: 1, failures: [{ id: "q", message: "m", reason: "predicate_false" }],
    }));
    const payload = buildPayload({
      workflowId: "22222222-2222-4222-8222-222222222222",
      data: { __trigger__: { source: "schedule", schedule_id: "33333333-3333-4333-8333-333333333333" } },
    });

    await expect(executeWorkerPayload(payload, { jobId: "bull-job-3" })).rejects.toThrow("Expectation 'q' failed");

    const queries = mockSql.mock.calls.map((call) => (call as any[])[0].join(" "));
    expect(queries.some((q) => q.includes("reason_code ="))).toBe(true);
    expect(queries.some((q) => q.includes("SET status = 'failed', finished_at = NOW(), error ="))).toBe(true);
    expect(queries.some((q) => /ALTER TABLE/i.test(q))).toBe(false);
  });

  it("keeps the legacy failure update for ordinary errors", async () => {
    mockIsPoolMode.mockReturnValue(true);
    mockExecuteWorkflow.mockRejectedValue(new Error("upstream exploded"));
    const payload = buildPayload({
      workflowId: "22222222-2222-4222-8222-222222222222",
      data: { __trigger__: { source: "schedule", schedule_id: "33333333-3333-4333-8333-333333333333" } },
    });

    await expect(executeWorkerPayload(payload, { jobId: "bull-job-4" })).rejects.toThrow("upstream exploded");

    const queries = mockSql.mock.calls.map((call) => (call as any[])[0].join(" "));
    expect(queries.some((q) => /ALTER TABLE/i.test(q))).toBe(false);
    expect(queries.some((q) => q.includes("reason_code ="))).toBe(false);
    expect(queries.some((q) => q.includes("SET status = 'failed', finished_at = NOW(), error ="))).toBe(true);
  });
});

describe("scheduled project gating never removes Redis from a stale consumer lookup", () => {
  /**
   * Regresión medida el 29-jul: 5 proyectos (uno pausado por impago, cuatro
   * slots del pool sin asignar) conservaban 16 tareas programadas armadas. Cada
   * disparo buscaba una configuración que filtra por is_active y fallaba: ~32
   * ejecuciones muertas al día, el segundo error más frecuente de la plataforma.
   * Los proyectos BORRADOS son el caso que ningún gancho de ciclo de vida puede
   * cubrir, porque su fila ya no existe: solo se pueden limpiar aquí.
   */
  const scheduleTrigger = {
    source: "schedule",
    schedule_id: "sched_1",
    cron_expression: "0 9 * * *",
    timezone: "Europe/Madrid",
  };

  beforeEach(() => {
    mockIsPoolMode.mockReset();
    mockIsPoolMode.mockReturnValue(true);
    mockGetProjectConfig.mockReset();
    mockRemoveRepeatable.mockReset();
    mockRemoveRepeatable.mockResolvedValue({ removed: true });
  });

  it("rejects an unavailable project without destroying future schedules", async () => {
    mockGetProjectConfig.mockResolvedValue(null);
    const payload = buildPayload({ data: { __trigger__: scheduleTrigger } });

    await expect(prepareWorkerPayload(payload)).rejects.toThrow(/Project config not found/);

    expect(mockRemoveRepeatable).not.toHaveBeenCalled();
  });

  it("no toca nada cuando el disparo no es un cron", async () => {
    mockGetProjectConfig.mockResolvedValue(null);
    const payload = buildPayload({ data: { __trigger__: { source: "http" } } });

    await expect(prepareWorkerPayload(payload)).rejects.toThrow(/Project config not found/);
    expect(mockRemoveRepeatable).not.toHaveBeenCalled();
  });

  it("no desarma nada si el proyecto sí se sirve", async () => {
    mockGetProjectConfig.mockResolvedValue(mockProjectConfig);
    const payload = buildPayload({ data: { __trigger__: scheduleTrigger } });

    await prepareWorkerPayload(payload);
    expect(mockRemoveRepeatable).not.toHaveBeenCalled();
  });

  it("blocks expired trials but preserves schedules for a later resume", async () => {
    mockGetProjectConfig.mockResolvedValue({
      ...mockProjectConfig,
      billing_state: "trial_expired",
      vertical_slug: "dytrainer",
    });
    const payload = buildPayload({ data: { __trigger__: scheduleTrigger } });

    await expect(prepareWorkerPayload(payload)).rejects.toThrow(/billing access is paused/);
    expect(mockRemoveRepeatable).not.toHaveBeenCalled();
  });

  it("rechaza también trabajos asíncronos durante el paywall sin tratarlos como crons", async () => {
    mockGetProjectConfig.mockResolvedValue({
      ...mockProjectConfig,
      billing_state: "trial_expired",
      vertical_slug: "dytrainer",
    });
    const payload = buildPayload({ data: { input: "queued before expiry" } });

    await expect(prepareWorkerPayload(payload)).rejects.toThrow(/billing access is paused/);
    expect(mockRemoveRepeatable).not.toHaveBeenCalled();
  });

  it("un fallo al desarmar no oculta el error original", async () => {
    // Mejor el ruido que ya teníamos que perder la traza del problema real.
    mockGetProjectConfig.mockResolvedValue(null);
    mockRemoveRepeatable.mockRejectedValue(new Error("redis caído"));
    const payload = buildPayload({ data: { __trigger__: scheduleTrigger } });

    await expect(prepareWorkerPayload(payload)).rejects.toThrow(/Project config not found/);
  });
});
