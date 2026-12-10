import { databaseInfrastructureResponse } from "../../database-infrastructure-error";
import { describe, expect, it } from "bun:test";
import { buildComputeArtifact, buildDenoUserWorkerSource } from "../artifact";
import { encodeComputeArtifactBundle } from "../artifact-bundle";
import { COMPUTE_HARD_LIMITS, normalizeComputeLimits, computeResultSchema } from "../contracts";
import { classifyJobFailure, describeJobFailure, jobResultError } from "../../../workers/run-failure";
import { ComputeRuntimeDisabledError, ComputeRuntimeLabClient, verifyArtifactIntegrity } from "../client";
import { loadComputeRuntimeLabConfig } from "../config";

const base = {
  projectId: "project-a",
  endpointId: "endpoint-a",
  nodeId: "node-a",
  createdAt: "2026-07-11T00:00:00.000Z",
};

type ComputeHandler = (request: Request) => Promise<Response>;

function generatedHandler(userCode: string, fetchImpl: typeof fetch): ComputeHandler {
  const source = buildDenoUserWorkerSource(userCode).replace(
    "const __dypaiNativeFetch = globalThis.fetch.bind(globalThis);",
    "const __dypaiNativeFetch = __fetch;",
  );
  let handler: ComputeHandler | undefined;
  const deno = { serve(value: ComputeHandler) { handler = value; } };
  new Function("__fetch", "Deno", source)(fetchImpl, deno);
  if (!handler) throw new Error("generated Compute harness did not register a handler");
  return handler;
}

const invocationRequest = () => new Request("http://dypai-user-worker/invoke", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    limits: {
      memoryMb: 128,
      wallTimeMs: 5_000,
      cpuSoftMs: 100,
      cpuHardMs: 250,
      responseBytes: 1_048_576,
      logEntries: 50,
    },
    identity: { invocationId: "invocation-a" },
    data: {},
    rpc: {
      url: "http://engine.internal/internal/compute/rpc",
      token: "signed-token-not-exposed",
      budgets: { db: 50, http: 10, storage: 20, dypai: 5 },
    },
  }),
});

describe("DYPAI Compute Fabric artifact", () => {
  it("uses a 2 MiB default response limit while retaining a separate hard cap", () => {
    expect(normalizeComputeLimits().responseBytes).toBe(2 * 1024 * 1024);
    expect(COMPUTE_HARD_LIMITS.responseBytes).toBeGreaterThan(2 * 1024 * 1024);
  });

  it("keeps the structured budget error catchable inside generated Compute code", async () => {
    const handler = generatedHandler(
      `async function main(ctx) {
        try {
          await ctx.http.get("https://api.example.com/page");
        } catch (error) {
          return {
            name: error.name,
            code: error.code,
            helper: error.helper,
            limit: error.limit,
            used: error.used,
            configured: ctx.limits.helpers.http,
            tokenExposed: "token" in ctx.limits,
          };
        }
      }`,
      (async () => Response.json({
        error: "Compute RPC http budget exhausted",
        code: "BUDGET_EXHAUSTED",
        helper: "http",
        limit: 10,
        used: 10,
      }, { status: 429 })) as unknown as typeof fetch,
    );

    const body = await (await handler(invocationRequest())).json() as any;
    expect(body).toMatchObject({
      ok: true,
      output: {
        name: "HelperBudgetExhaustedError",
        code: "BUDGET_EXHAUSTED",
        helper: "http",
        limit: 10,
        used: 10,
        configured: 10,
        tokenExposed: false,
      },
    });
  });

  it("marks an unhandled budget exhaustion as a failed Compute result", async () => {
    const handler = generatedHandler(
      "async function main(ctx) { return ctx.dypai.run('child', {}); }",
      (async () => Response.json({
        error: "Compute RPC dypai budget exhausted",
        code: "BUDGET_EXHAUSTED",
        helper: "dypai",
        limit: 5,
        used: 5,
      }, { status: 429 })) as unknown as typeof fetch,
    );

    const body = await (await handler(invocationRequest())).json() as any;
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("BUDGET_EXHAUSTED");
    expect(body.error.message).toContain("Compute RPC dypai budget exhausted");
  });

  it("keeps a child's expectation failure catchable inside generated Compute code (DYP-266)", async () => {
    const handler = generatedHandler(
      `async function main(ctx) {
        try {
          await ctx.dypai.run("child", {});
        } catch (error) {
          return { name: error.name, code: error.code, reason_code: error.reason_code, failures: error.expect_result.failures.map((f) => f.id) };
        }
      }`,
      (async () => Response.json({
        error: "Expectation 'queue_drained' failed: Reports still pending",
        code: "EXPECT_FAILED",
        reason_code: "expect_failed",
        expect_result: { passed: false, evaluated: 1, failures: [{ id: "queue_drained", message: "Reports still pending", reason: "predicate_false" }] },
      }, { status: 500 })) as unknown as typeof fetch,
    );

    const body = await (await handler(invocationRequest())).json() as any;
    expect(body).toMatchObject({
      ok: true,
      output: { name: "ExpectationFailedError", code: "EXPECT_FAILED", reason_code: "expect_failed", failures: ["queue_drained"] },
    });
  });

  it("carries an uncaught child expectation failure as the cause of a USER_CODE_ERROR", async () => {
    const handler = generatedHandler(
      "async function main(ctx) { return ctx.dypai.run('child', {}); }",
      (async () => Response.json({
        error: "Expectation 'queue_drained' failed: Reports still pending",
        code: "EXPECT_FAILED",
        reason_code: "expect_failed",
        expect_result: { passed: false, evaluated: 1, failures: [{ id: "queue_drained", message: "Reports still pending", reason: "predicate_false" }] },
      }, { status: 500 })) as unknown as typeof fetch,
    );

    const body = await (await handler(invocationRequest())).json() as any;
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("USER_CODE_ERROR");
    expect(body.error.message).toContain("Expectation 'queue_drained' failed");
    expect(body.error.cause).toEqual({
      code: "EXPECT_FAILED",
      reason_code: "expect_failed",
      expect_result: { passed: false, evaluated: 1, failures: [{ id: "queue_drained", message: "Reports still pending", reason: "predicate_false" }] },
    });
  });

  it("preserves distinct preflight codes through the generated harness", async () => {
    for (const [code, reason_code, reason] of [
      ["EXPECT_RUNTIME_REJECTED", "expectations_rejected", "runtime_rejected"],
      ["EXPECT_DEFINITION_INVALID", "expectations_invalid", "invalid_definition"],
    ]) {
      const payload = { error: "preflight refused", code, reason_code, expect_result: {
        passed: false, evaluated: 0, failures: [{ id: "expectations", message: "refused", reason }],
      } };
      const fetcher = (async () => Response.json(payload, { status: 503 })) as unknown as typeof fetch;
      const caught = generatedHandler(`async function main(ctx) {
        try { return await ctx.dypai.run('child', {}); } catch(e) { return {code:e.code, reason_code:e.reason_code}; }
      }`, fetcher);
      expect((await (await caught(invocationRequest())).json() as any).output).toEqual({ code, reason_code });
      const uncaught = generatedHandler("async function main(ctx) { return ctx.dypai.run('child', {}); }", fetcher);
      const body = await (await uncaught(invocationRequest())).json() as any;
      expect(computeResultSchema.safeParse(body).success).toBe(true);
      expect(body.error).toMatchObject({ code: "USER_CODE_ERROR", cause: { code, reason_code } });
    }
  });

  it("keeps a child's Compute failure failed and its cause through the job roundtrip", async () => {
    for (const message of ["timeout backlog", "cancelled backlog"]) {
      const cause = { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: {
        passed: false, evaluated: 1, failures: [{ id: "child", message, reason: "predicate_false" }],
      } };
      for (const rpcPayload of [{ error: message, ...cause }, { error: message, cause }]) {
        const handler = generatedHandler("async function main(ctx) { return ctx.dypai.run('child', {}); }",
          (async () => Response.json(rpcPayload, { status: 500 })) as unknown as typeof fetch);
        const body = await (await handler(invocationRequest())).json() as any;
        expect(body.error.code).toBe("USER_CODE_ERROR");
        const parent = Object.assign(new Error(body.error.message), { name: "CodeSandboxError", cause: body.error.cause });
        expect(classifyJobFailure(parent)).toBe("failed");
        const rebuilt = jobResultError(JSON.parse(JSON.stringify({ error: parent.message, ...describeJobFailure(parent) })));
        expect(classifyJobFailure(rebuilt)).toBe("failed");
        expect(rebuilt.cause).toEqual(cause);
      }
    }
  });

  it("preserves database infrastructure through RPC, Compute schema and job persistence without replay", async () => {
    for (const [driver, expected] of [
      [{code:"53300",message:'too many connections for database "private-db"'}, "DB_CONNECTION_LIMIT"],
      [{code:"08P01",message:'server login has been failing, cached error: too many connections for database "private-db" ('}, "DB_CONNECTION_LIMIT"],
      [{code:"DB_POOL_TIMEOUT"}, "DB_POOL_TIMEOUT"],
      [{code:"CONNECT_TIMEOUT"}, "DB_CONNECTION_UNAVAILABLE"],
    ] as const) {
      const payload=databaseInfrastructureResponse(driver,"query","invocation-a")!;
      let calls=0;
      const handler=generatedHandler("async function main(ctx) { return ctx.db.query('SELECT 1'); }", (async()=>{
        calls++; return Response.json(payload,{status:503});
      }) as unknown as typeof fetch);
      const response=await handler(invocationRequest());
      expect(response.status).toBe(503);
      const body=await response.json() as any;
      expect(computeResultSchema.safeParse(body).success).toBe(true);
      expect(body.error).toMatchObject({code:expected,retryable:false,cause:{code:expected,origin:"infrastructure",helper:"db",operation:"query",invocation_id:"invocation-a"}});
      expect(JSON.stringify(body)).not.toContain("private-db");
      expect(calls).toBe(1);
      const thrown=Object.assign(new Error(body.error.message),{name:"CodeSandboxError",code:body.error.code,cause:body.error.cause});
      const details=describeJobFailure(thrown);
      expect(details.reasonCode).toBe(expected.toLowerCase());
      const rebuilt=jobResultError(JSON.parse(JSON.stringify({error:thrown.message,...details})));
      expect(rebuilt).toMatchObject({code:expected,cause:body.error.cause,retryable:false});
      expect(classifyJobFailure(rebuilt)).toBe("failed");
    }
  });

  it("keeps infrastructure catchable and ordinary SQL/user failures as USER_CODE_ERROR", async () => {
    const payload=databaseInfrastructureResponse({code:"53300"},"query","invocation-a")!;
    const caught=generatedHandler(`async function main(ctx) {
      try { return await ctx.db.query('SELECT 1'); }
      catch(e) { return {code:e.code,origin:e.origin,helper:e.helper,operation:e.operation,invocation_id:e.invocation_id,retryable:e.retryable}; }
    }`,(async()=>Response.json(payload,{status:503})) as unknown as typeof fetch);
    expect((await (await caught(invocationRequest())).json() as any).output).toMatchObject({code:"DB_CONNECTION_LIMIT",origin:"infrastructure",invocation_id:"invocation-a",retryable:false});
    for (const code of ["async function main(ctx) { return ctx.db.query('not SQL'); }","async function main() { throw Error('user failure'); }"]) {
      const handler=generatedHandler(code,(async()=>Response.json({error:"syntax error",code:"42601"},{status:400})) as unknown as typeof fetch);
      const response=await handler(invocationRequest());
      expect(response.status).toBe(422);
      expect((await response.json() as any).error).toMatchObject({code:"USER_CODE_ERROR",retryable:false});
    }
  });

  // Cambiar el harness cambia estos hashes: el artifactHash sale de la fuente
  // generada, no sólo del código del usuario. Actualizarlos es una decisión
  // deliberada, y arrastra una condición de despliegue: cualquier otro
  // productor de artefactos (el backend compiler) tiene que llevar el MISMO
  // harness, o el mismo código de usuario producirá hashes distintos en cada
  // lado. Vector actualizado el 4-sep-2026 al añadir presupuestos visibles y
  // el error estructurado de los helpers (DYP-268). Vector actualizado el
  // 5-sep-2026 al transportar el fallo de expectativa de un hijo (DYP-266).
  it("matches the backend compiler compatibility vector", () => {
    const artifact = buildComputeArtifact({
      projectId: "6b42b1d6-5226-41ab-9037-ef7b43740f8b",
      endpointId: "calculate",
      nodeId: "run-js",
      userCode: "async function main(data) { return { value: data.value + 1 }; }",
      limits: { wallTimeMs: 5000 },
    });
    const bundle = encodeComputeArtifactBundle(artifact);
    expect({
      artifactHash: artifact.manifest.artifactHash,
      bundleHash: bundle.bundleHash,
      sourceHash: artifact.manifest.sourceHash,
      sourceBytes: artifact.manifest.sourceBytes,
      bundleBytes: bundle.bytes.byteLength,
    }).toEqual({
      artifactHash: "12e4c739172c0f96ac659a5ef9013b1c044b388d37fbb269bc3726f1cc60af56",
      bundleHash: "b8fba959c3fc98455464052cf8f8c3d650df05d7fe6e5cd31d23020497974626",
      sourceHash: "f00aade2f76903bd8390d06c48c0cf8179e4704abbd1e5676dbfa474adffbe5f",
      sourceBytes: 15605,
      bundleBytes: 16857,
    });
  });

  describe("ctx.secrets", () => {
    // The harness is generated source, so exercise the real thing.
    const makeSecrets = () => {
      const src = buildDenoUserWorkerSource("async function main(ctx) { return {}; }");
      const body = src.slice(src.indexOf("function __dypaiSecrets"), src.indexOf("function __dypaiReadFirstParam"));
      return new Function(`${body}\nreturn __dypaiSecrets;`)() as (e: unknown) => Record<string, string>;
    };

    it("names each of the three reasons a secret is missing", () => {
      const secrets = makeSecrets();
      expect(() => secrets({ secrets: {}, secretsAccess: { granted: false, referenced: [] } }).TOKEN)
        .toThrow(/requires the 'secrets.read' capability/);
      expect(() => secrets({ secrets: {}, secretsAccess: { granted: true, referenced: [] } }).TOKEN)
        .toThrow(/was not delivered/);
      expect(() => secrets({ secrets: {}, secretsAccess: { granted: true, referenced: ["TOKEN"] } }).TOKEN)
        .toThrow(/not configured in this project/);
    });

    it("points an absent secret at the optional-secret escape hatch", () => {
      const secrets = makeSecrets();
      expect(() => secrets({ secrets: {}, secretsAccess: { granted: true, referenced: ["TOKEN"] } }).TOKEN)
        .toThrow(/"TOKEN" in ctx.secrets/);
    });

    it("returns a delivered secret without complaining", () => {
      const secrets = makeSecrets();
      expect(secrets({ secrets: { TOKEN: "v" }, secretsAccess: { granted: true, referenced: ["TOKEN"] } }).TOKEN)
        .toBe("v");
    });

    it("keeps inspection working so a step that ignores secrets cannot break", () => {
      // Only a direct read of an absent key throws; `in`, Object.keys, spread
      // and JSON.stringify stay intact, and `in` is how you read an optional.
      const bare = makeSecrets()({ secrets: {}, secretsAccess: { granted: false, referenced: [] } });
      expect("TOKEN" in bare).toBe(false);
      expect(Object.keys(bare)).toEqual([]);
      expect({ ...bare }).toEqual({});
      expect(JSON.stringify({ secrets: bare })).toBe('{"secrets":{}}');
      expect(Boolean(bare)).toBe(true);
    });
  });

  it("is deterministic for the same code and metadata", () => {
    const first = buildComputeArtifact({ ...base, userCode: "async function main(data) { return data.x + 1; }" });
    const second = buildComputeArtifact({ ...base, userCode: "async function main(data) { return data.x + 1; }" });
    expect(second.manifest.artifactHash).toBe(first.manifest.artifactHash);
    expect(second.source).toBe(first.source);
    verifyArtifactIntegrity(first);
  });

  it("changes the content hash when user code changes", () => {
    const first = buildComputeArtifact({ ...base, userCode: "function main() { return 1; }" });
    const second = buildComputeArtifact({ ...base, userCode: "function main() { return 2; }" });
    expect(second.manifest.artifactHash).not.toBe(first.manifest.artifactHash);
    expect(second.manifest.sourceHash).not.toBe(first.manifest.sourceHash);
  });

  it("binds identical source to its project identity", () => {
    const first = buildComputeArtifact({ ...base, userCode: "function main() { return 1; }" });
    const second = buildComputeArtifact({ ...base, projectId: "project-b", userCode: "function main() { return 1; }" });
    expect(second.manifest.sourceHash).toBe(first.manifest.sourceHash);
    expect(second.manifest.artifactHash).not.toBe(first.manifest.artifactHash);
  });

  it("binds HTTP hosts into the immutable identity and workflow reference", () => {
    const first = buildComputeArtifact({
      ...base,
      userCode: "async function main(data, { http }) { return http.get('https://api.example.com'); }",
      capabilities: ["http.allowlist"],
      httpAllowedHosts: ["api.example.com"],
    });
    const second = buildComputeArtifact({
      ...base,
      userCode: "async function main(data, { http }) { return http.get('https://api.example.com'); }",
      capabilities: ["http.allowlist"],
      httpAllowedHosts: ["api2.example.com"],
    });
    expect(first.manifest.httpAllowedHosts).toEqual(["api.example.com"]);
    expect(second.manifest.artifactHash).not.toBe(first.manifest.artifactHash);
  });

  it("places user imports before the generated Deno harness", () => {
    const source = buildDenoUserWorkerSource('import dayjs from "npm:dayjs";\nexport function main() { return dayjs; }');
    expect(source.indexOf("import dayjs")).toBeLessThan(source.indexOf("DYPAI Compute Fabric harness"));
    expect(source).toContain("Deno.serve");
    expect(source).toContain("invocation has no RPC capability");
    expect(source).toContain('query: (query, params = []) => call("db", "query", [query, params])');
  });

  it("rejects code above the hard source limit", () => {
    expect(() => buildDenoUserWorkerSource("x".repeat(COMPUTE_HARD_LIMITS.sourceBytes + 1))).toThrow(/exceeds/);
  });

  it("rejects invalid CPU limit ordering", () => {
    expect(() => normalizeComputeLimits({ cpuSoftMs: 500, cpuHardMs: 100 })).toThrow(/cpuSoftMs/);
  });

  it("deduplicates and sorts capabilities", () => {
    const artifact = buildComputeArtifact({
      ...base,
      userCode: "function main() { return true; }",
      capabilities: ["storage.user", "db.user", "storage.user"],
    });
    expect(artifact.manifest.capabilities).toEqual(["db.user", "storage.user"]);
  });
});

describe("DYPAI Compute Fabric lab config", () => {
  it("is fail-closed and disabled by default", async () => {
    const config = loadComputeRuntimeLabConfig({});
    expect(config.enabled).toBe(false);
    expect(config.jitEnabled).toBe(false);
    const client = new ComputeRuntimeLabClient(config);
    const artifact = buildComputeArtifact({ ...base, userCode: "function main() { return true; }" });
    expect(client.deploy(artifact)).rejects.toBeInstanceOf(ComputeRuntimeDisabledError);
  });

  it("requires an explicit flag for lab JIT compilation", () => {
    const config = loadComputeRuntimeLabConfig({ DYPAI_COMPUTE_LAB_JIT_ENABLED: "true" });
    expect(config.jitEnabled).toBe(true);
  });

  it("requires a strong control token when explicitly enabled", () => {
    expect(() => loadComputeRuntimeLabConfig({ DYPAI_COMPUTE_LAB_ENABLED: "true", DYPAI_COMPUTE_LAB_TOKEN: "short" }))
      .toThrow(/at least 32/);
  });
});
