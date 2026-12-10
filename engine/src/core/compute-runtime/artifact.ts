import { createHash } from "node:crypto";
import {
  COMPUTE_HARD_LIMITS,
  COMPUTE_PROTOCOL_VERSION,
  COMPUTE_RUNTIME,
  computeArtifactSchema,
  computeHttpAllowedHostSchema,
  normalizeComputeLimits,
  type ComputeArtifact,
  type ComputeArtifactManifest,
  type ComputeLimits,
} from "./contracts";

export interface BuildComputeArtifactInput {
  projectId: string;
  endpointId: string;
  nodeId: string;
  userCode: string;
  capabilities?: ComputeArtifactManifest["capabilities"];
  httpAllowedHosts?: string[];
  limits?: Partial<ComputeLimits>;
  createdAt?: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export type ArtifactIdentityFields = Pick<
  ComputeArtifactManifest,
  | "protocolVersion"
  | "runtime"
  | "projectId"
  | "endpointId"
  | "nodeId"
  | "sourceHash"
  | "capabilities"
  | "httpAllowedHosts"
  | "limits"
>;

/** Canonical deployment identity. createdAt/sourceBytes are descriptive only. */
export function computeArtifactIdentityHash(fields: ArtifactIdentityFields): string {
  return sha256(JSON.stringify({
    protocolVersion: fields.protocolVersion,
    runtime: fields.runtime,
    projectId: fields.projectId,
    endpointId: fields.endpointId,
    nodeId: fields.nodeId,
    sourceHash: fields.sourceHash,
    capabilities: fields.capabilities,
    ...(fields.httpAllowedHosts !== undefined
      ? { httpAllowedHosts: fields.httpAllowedHosts }
      : {}),
    limits: fields.limits,
  }));
}

/**
 * Builds a complete Deno user-worker module. It intentionally contains no
 * platform credentials. Per-invocation RPC grants arrive in the request body
 * and stay outside the ctx object exposed to user code.
 */
export function buildDenoUserWorkerSource(userCode: string): string {
  if (!userCode.trim()) throw new Error("JavaScript code cannot be empty");
  const userBytes = Buffer.byteLength(userCode, "utf8");
  if (userBytes > COMPUTE_HARD_LIMITS.sourceBytes) {
    throw new Error(`JavaScript source exceeds ${COMPUTE_HARD_LIMITS.sourceBytes} bytes`);
  }

  return `${userCode}

// ─── DYPAI Compute Fabric harness v1 (generated; do not edit) ──────────────
const __dypaiNativeFetch = globalThis.fetch.bind(globalThis);

function __dypaiSafeValue(value) {
  try {
    return typeof value === "object" && value !== null
      ? JSON.parse(JSON.stringify(value))
      : value;
  } catch {
    return String(value);
  }
}

// Reading a secret that was not delivered used to yield undefined, so a step
// missing its grant returned empty results and logged nothing. The RPC helpers
// already throw in that situation; this makes secrets behave the same way, and
// names which of the three reasons applies, because each has a different fix.
// Absent keys throw only on a direct read: \`in\`, spread, Object.keys and
// JSON.stringify keep working, so \`"X" in ctx.secrets\` is the way to read an
// optional secret.
function __dypaiSecrets(envelope) {
  const values = Object.freeze(Object.assign({}, (envelope && envelope.secrets) || {}));
  const access = (envelope && envelope.secretsAccess) || {};
  const granted = access.granted === true;
  const referenced = Array.isArray(access.referenced) ? access.referenced : [];
  // Object protocol the runtime itself reaches for; never a secret name.
  const passthrough = ["then", "toJSON", "inspect", "nodeType"];
  return new Proxy(values, {
    get(target, prop, receiver) {
      if (typeof prop !== "string" || prop in target || passthrough.indexOf(prop) !== -1) {
        return Reflect.get(target, prop, receiver);
      }
      if (!granted) {
        throw new Error(
          "ctx.secrets." + prop + " requires the 'secrets.read' capability. "
          + "Add it to compute.capabilities on this step.",
        );
      }
      if (referenced.indexOf(prop) === -1) {
        throw new Error(
          "ctx.secrets." + prop + " was not delivered. 'secrets.read' is declared, but only "
          + "secrets the publication gate can see named literally as ctx.secrets." + prop
          + " are shipped. Read it through a parameter called 'ctx', with a literal key.",
        );
      }
      throw new Error(
        "ctx.secrets." + prop + " is not configured in this project.\\n"
        + 'If ' + prop + ' is optional, guard it with: "' + prop + '" in ctx.secrets',
      );
    },
  });
}

function __dypaiReadFirstParam(srcRaw) {
  const src = String(srcRaw || "").trim();
  const arrow = src.indexOf("=>");
  const open = src.indexOf("(");
  if (arrow >= 0 && (open < 0 || arrow < open)) {
    const before = src.slice(0, arrow).trim().replace(/^async\\s+/, "").trim();
    if (!before || before.includes(" ") || before.includes("=")) return { name: "", destructured: false };
    return {
      name: before[0] === "{" || before[0] === "[" ? "" : before,
      destructured: before[0] === "{" || before[0] === "[",
    };
  }
  if (open < 0) return { name: "", destructured: false };
  let depth = 0;
  let first = "";
  for (let i = open + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (depth === 0 && ch === ")") break;
      depth = Math.max(0, depth - 1);
    }
    if (ch === "," && depth === 0) break;
    first += ch;
  }
  first = first.trim();
  if (!first) return { name: "", destructured: false };
  if (first[0] === "{" || first[0] === "[") return { name: "", destructured: true };
  const eq = first.indexOf("=");
  if (eq >= 0) first = first.slice(0, eq).trim();
  if (/^[A-Za-z_$][\\w$]*$/.test(first)) return { name: first, destructured: false };
  return { name: "", destructured: false };
}

// Descompresión DENTRO del isolate: DecompressionStream es nativo en Deno, así
// que no hay salto RPC y la expansión ocurre donde hay techo de memoria y de
// CPU por ejecución. Un helper de descompresión en el puente pondría la bomba
// en el proceso compartido — es un no-objetivo explícito. DYP-277.
const __DYPAI_GUNZIP_MAX_BYTES = 16 * 1024 * 1024;
const __DYPAI_GUNZIP_CEILING_BYTES = 32 * 1024 * 1024;

function __dypaiToBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof input === "string") return Uint8Array.from(atob(input), (c) => c.charCodeAt(0));
  throw new Error("ctx.compress.gunzip() expects base64 text, a Uint8Array or an ArrayBuffer.");
}

const __dypaiCompress = Object.freeze({
  async gunzip(input, options) {
    const max = Math.min(
      Math.max(1, Math.floor((options && options.maxBytes) || __DYPAI_GUNZIP_MAX_BYTES)),
      __DYPAI_GUNZIP_CEILING_BYTES,
    );
    const bytes = __dypaiToBytes(input);
    if (!(bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) {
      throw new Error("ctx.compress.gunzip(): the input is not gzip (it does not start with 1f 8b).");
    }
    const tooBig = () => new Error(
      "ctx.compress.gunzip(): the data expands past the " + Math.round(max / 1024 / 1024)
      + " MB limit. Decompress it outside the workflow, or process the report in parts.",
    );

    // El techo se comprueba por trozo, así que una bomba muere en los primeros
    // megabytes en vez de materializarse entera. Y el camino de texto decodifica
    // SEGÚN LLEGA: acumular los bytes, concatenarlos y decodificar al final
    // multiplica el pico por cuatro — medido, 147 MB para 32 MB de salida en un
    // isolate de 128. En flujo son 82 MB.
    const source = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));

    if (options && options.as === "bytes") {
      const reader = source.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        total += step.value.length;
        if (total > max) { await reader.cancel(); throw tooBig(); }
        chunks.push(step.value);
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
      let binary = "";
      for (let i = 0; i < out.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
      }
      return btoa(binary);
    }

    const reader = source.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    let total = 0;
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.length;
      if (total > max) { await reader.cancel(); throw tooBig(); }
      text += step.value;
    }
    return text;
  },
});

const __dypaiExpectationReasons = Object.freeze({
  EXPECT_FAILED: "expect_failed",
  EXPECT_RUNTIME_REJECTED: "expectations_rejected",
  EXPECT_DEFINITION_INVALID: "expectations_invalid",
});
function __dypaiExpectationCause(error) {
  if (!error || !Object.hasOwn(__dypaiExpectationReasons, error.code)) return undefined;
  return { code: error.code, reason_code: __dypaiExpectationReasons[error.code], expect_result: error.expect_result };
}
function __dypaiDatabaseCause(error) {
  if (!error || error.origin !== "infrastructure" || error.helper !== "db"
    || ["DB_CONNECTION_LIMIT", "DB_CONNECTION_UNAVAILABLE", "DB_POOL_TIMEOUT"].indexOf(error.code) === -1
    || ["query", "select", "insert", "update", "delete"].indexOf(error.operation) === -1) return undefined;
  return {
    code: error.code, origin: "infrastructure", helper: "db", operation: error.operation,
    ...(typeof error.invocation_id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(error.invocation_id)
      ? { invocation_id: error.invocation_id } : {}),
  };
}
function __dypaiRpcError(helper, op, result, status) {
  const detail = result && typeof result.error === "string"
    ? result.error
    : "HTTP " + status;
  const error = new Error("ctx." + helper + "." + op + ": " + detail);
  if (result && result.code === "BUDGET_EXHAUSTED") {
    error.name = "HelperBudgetExhaustedError";
    error.code = "BUDGET_EXHAUSTED";
    error.helper = helper;
    error.limit = Number(result.limit);
    error.used = Number(result.used);
  }
  const infrastructure = helper === "db" && __dypaiDatabaseCause(result);
  if (infrastructure) {
    error.name = "DatabaseInfrastructureError";
    Object.assign(error, infrastructure, { retryable: false });
  }
  const expectation = __dypaiExpectationCause(result);
  if (expectation) {
    // The child endpoint ran but its .expect(...) did not hold (DYP-266).
    // The parent decides: catch and recover, or let it fail this node.
    error.name = expectation.code === "EXPECT_FAILED" ? "ExpectationFailedError" : "ExpectationPreflightError";
    Object.assign(error, expectation);
  }
  const cause = __dypaiExpectationCause(result && result.cause) || __dypaiDatabaseCause(result && result.cause);
  if (cause) error.cause = cause;
  return error;
}

function __dypaiLimits(envelope) {
  const compute = envelope && envelope.limits && typeof envelope.limits === "object"
    ? envelope.limits
    : {};
  const grant = envelope && envelope.rpc && typeof envelope.rpc === "object"
    ? envelope.rpc
    : {};
  const helpers = grant.budgets && typeof grant.budgets === "object"
    ? grant.budgets
    : {};
  return Object.freeze(Object.assign({}, compute, {
    helpers: Object.freeze(Object.assign({}, helpers)),
  }));
}

function __dypaiRpc(envelope) {
  const grant = envelope && envelope.rpc;
  const call = async (helper, op, args) => {
    if (!grant || typeof grant.url !== "string" || typeof grant.token !== "string") {
      throw new Error("ctx." + helper + ": invocation has no RPC capability");
    }
    const response = await __dypaiNativeFetch(grant.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer " + grant.token,
        "x-dypai-invocation-id": String(envelope.identity && envelope.identity.invocationId || ""),
      },
      body: JSON.stringify({ helper, op, args }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.error) {
      throw __dypaiRpcError(helper, op, result, response.status);
    }
    return result.result;
  };
  return Object.freeze({
    db: Object.freeze({
      query: (query, params = []) => call("db", "query", [query, params]),
      select: (table, opts) => call("db", "select", [table, opts]),
      insert: (table, data) => call("db", "insert", [table, data]),
      update: (table, data, where) => call("db", "update", [table, data, where]),
      delete: (table, where) => call("db", "delete", [table, where]),
    }),
    http: Object.freeze({
      get: (url, options) => call("http", "get", [url, options]),
      post: (url, body, options) => call("http", "post", [url, body, options]),
      put: (url, body, options) => call("http", "put", [url, body, options]),
      patch: (url, body, options) => call("http", "patch", [url, body, options]),
      delete: (url, options) => call("http", "delete", [url, options]),
    }),
    storage: Object.freeze({
      read: (bucket, path, options) => call("storage", "read", [bucket, path, options]),
      list: (bucket, prefix, limit) => call("storage", "list", [bucket, prefix, limit]),
      getUrl: (bucket, path, minutes) => call("storage", "getUrl", [bucket, path, minutes]),
      delete: (bucket, path) => call("storage", "delete", [bucket, path]),
      upload: (bucket, filename, content, contentType) =>
        call("storage", "upload", [bucket, filename, content, contentType]),
    }),
    dypai: Object.freeze({
      run: (endpointName, data) => call("dypai", "run", [endpointName, data]),
    }),
  });
}

Deno.serve(async (request) => {
  const startedAt = performance.now();
  const logs = [];
  let maxLogs = 50;
  const originalConsole = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  const capture = (level) => (...args) => {
    if (logs.length < maxLogs) logs.push({ level, args: args.slice(0, 32).map(__dypaiSafeValue) });
  };

  try {
    if (request.method !== "POST") {
      return Response.json({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "POST required", retryable: false }, logs }, { status: 405 });
    }
    const envelope = await request.json();
    maxLogs = Math.max(0, Math.min(100, Number(envelope && envelope.limits && envelope.limits.logEntries) || 50));
    if (envelope && envelope.__dypaiSmoke__ === true) {
      return Response.json({
        ok: true,
        output: null,
        logs,
        metrics: { wallTimeMs: Math.max(0, performance.now() - startedAt), artifactCacheHit: false, responseBytes: 0 },
      });
    }
    console.log = capture("log");
    console.warn = capture("warn");
    console.error = capture("error");

    if (typeof main !== "function") {
      throw new Error("Code must define main(data, ctx) or main(ctx)");
    }

    const rpc = __dypaiRpc(envelope);
    const identity = envelope.identity || {};
    const data = envelope.data;
    const input = envelope.input === undefined ? data : envelope.input;
    const ctx = Object.freeze({
      input,
      automation: envelope.automation || {},
      nodes: envelope.nodes || {},
      user: Object.freeze({
        id: identity.userId ?? null,
        role: identity.userRole ?? null,
        email: identity.userEmail ?? null,
      }),
      env: Object.freeze(envelope.env || {}),
      secrets: __dypaiSecrets(envelope),
      db: rpc.db,
      http: rpc.http,
      storage: rpc.storage,
      dypai: rpc.dypai,
      compress: __dypaiCompress,
      limits: __dypaiLimits(envelope),
      now: new Date().toISOString(),
    });

    const firstParam = __dypaiReadFirstParam(main.toString());
    const ctxOnly = main.length <= 1
      && (firstParam.destructured || (firstParam.name !== "" && firstParam.name !== "data"));
    const output = ctxOnly
      ? await main(ctx)
      : main.length <= 1
        ? await main(data)
        : await main(data, ctx);

    const body = {
      ok: true,
      output: output === undefined ? null : output,
      logs,
      metrics: {
        wallTimeMs: Math.max(0, performance.now() - startedAt),
        artifactCacheHit: false,
        responseBytes: 0,
      },
    };
    return Response.json(body);
  } catch (error) {
    // A child endpoint's expectation failure (ctx.dypai.run, DYP-266) that the
    // user code did not catch: this node fails as user code, and the cause
    // travels structured so the engine records it without mistaking it for
    // an expectation of the parent.
    const infrastructure = __dypaiDatabaseCause(error) || __dypaiDatabaseCause(error && error.cause);
    const cause = infrastructure || __dypaiExpectationCause(error) || __dypaiExpectationCause(error && error.cause);
    return Response.json({
      ok: false,
      error: {
        code: infrastructure ? infrastructure.code : error && error.code === "BUDGET_EXHAUSTED"
          ? "BUDGET_EXHAUSTED"
          : "USER_CODE_ERROR",
        message: String(error && error.message || error).slice(0, 4096),
        retryable: false,
        ...(cause ? { cause } : {}),
      },
      logs,
      metrics: {
        wallTimeMs: Math.max(0, performance.now() - startedAt),
        artifactCacheHit: false,
        responseBytes: 0,
      },
    }, { status: infrastructure ? 503 : 422 });
  } finally {
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
  }
});
`;
}

export function buildComputeArtifact(input: BuildComputeArtifactInput): ComputeArtifact {
  const source = buildDenoUserWorkerSource(input.userCode);
  const sourceBytes = Buffer.byteLength(source, "utf8");
  if (sourceBytes > COMPUTE_HARD_LIMITS.sourceBytes) {
    throw new Error(`Generated artifact exceeds ${COMPUTE_HARD_LIMITS.sourceBytes} bytes`);
  }

  const capabilities = [...new Set(input.capabilities || [])].sort() as ComputeArtifactManifest["capabilities"];
  const httpAllowedHosts = [...new Set(input.httpAllowedHosts || [])]
    .map((host) => computeHttpAllowedHostSchema.parse(host))
    .sort();
  if (capabilities.includes("http.allowlist") !== (httpAllowedHosts.length > 0)) {
    throw new Error("http.allowlist capability and httpAllowedHosts must be declared together");
  }
  const limits = normalizeComputeLimits(input.limits);
  const sourceHash = sha256(source);
  const identity = {
    protocolVersion: COMPUTE_PROTOCOL_VERSION,
    runtime: COMPUTE_RUNTIME,
    projectId: input.projectId,
    endpointId: input.endpointId,
    nodeId: input.nodeId,
    sourceHash,
    capabilities,
    httpAllowedHosts,
    limits,
  } as const;
  const manifest: ComputeArtifactManifest = {
    ...identity,
    artifactHash: computeArtifactIdentityHash(identity),
    sourceBytes,
    createdAt: input.createdAt || new Date().toISOString(),
  };

  return computeArtifactSchema.parse({ manifest, source });
}
