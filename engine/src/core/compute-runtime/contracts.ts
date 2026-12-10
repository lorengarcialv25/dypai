import { z } from "zod";

export const COMPUTE_PROTOCOL_VERSION = 1 as const;
export const COMPUTE_RUNTIME = "deno-v1" as const;

export const COMPUTE_HARD_LIMITS = Object.freeze({
  sourceBytes: 2 * 1024 * 1024,
  requestBytes: 4 * 1024 * 1024,
  responseBytes: 4 * 1024 * 1024,
  // Ceilings for what a manifest may DECLARE (capacity Fase 1: raised so the
  // size ladder up to Large fits). What actually runs is still bounded by the
  // runtime's DYPAI_COMPUTE_MAX_* env caps on the Compute deployment.
  memoryMb: 1024,
  wallTimeMs: 600_000,
  cpuHardMs: 30_000,
  logEntries: 100,
});

export const COMPUTE_DEFAULT_LIMITS = Object.freeze({
  memoryMb: 128,
  wallTimeMs: 5_000,
  cpuSoftMs: 100,
  cpuHardMs: 250,
  responseBytes: 2 * 1024 * 1024,
  logEntries: 50,
});

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "expected lowercase SHA-256 hex");
const nonEmptyId = z.string().trim().min(1).max(256);
export const computeHttpAllowedHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(253)
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

export const computeCapabilitySchema = z.enum([
  "db.user",
  "db.project",
  "storage.user",
  "storage.project",
  "http.allowlist",
  "dypai.invoke",
  "secrets.read",
]);

export const computeLimitsSchema = z
  .object({
    memoryMb: z.number().int().min(16).max(COMPUTE_HARD_LIMITS.memoryMb),
    wallTimeMs: z.number().int().min(50).max(COMPUTE_HARD_LIMITS.wallTimeMs),
    cpuSoftMs: z.number().int().min(1).max(COMPUTE_HARD_LIMITS.cpuHardMs),
    cpuHardMs: z.number().int().min(1).max(COMPUTE_HARD_LIMITS.cpuHardMs),
    responseBytes: z.number().int().min(1024).max(COMPUTE_HARD_LIMITS.responseBytes),
    logEntries: z.number().int().min(0).max(COMPUTE_HARD_LIMITS.logEntries),
  })
  .strict()
  .superRefine((limits, ctx) => {
    if (limits.cpuSoftMs > limits.cpuHardMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cpuSoftMs"],
        message: "cpuSoftMs cannot exceed cpuHardMs",
      });
    }
  });

export type ComputeLimits = z.infer<typeof computeLimitsSchema>;

/** Per-invocation helper ceilings selected from the project's current size. */
export const computeHelperBudgetsSchema = z
  .object({
    db: z.number().int().min(0).max(10_000),
    http: z.number().int().min(0).max(10_000),
    storage: z.number().int().min(0).max(10_000),
    dypai: z.number().int().min(0).max(1_000),
  })
  .strict();

export type ComputeHelperBudgets = z.infer<typeof computeHelperBudgetsSchema>;

export function normalizeComputeLimits(input?: Partial<ComputeLimits>): ComputeLimits {
  return computeLimitsSchema.parse({ ...COMPUTE_DEFAULT_LIMITS, ...(input || {}) });
}

export const computeArtifactManifestSchema = z
  .object({
    protocolVersion: z.literal(COMPUTE_PROTOCOL_VERSION),
    runtime: z.literal(COMPUTE_RUNTIME),
    projectId: nonEmptyId,
    endpointId: nonEmptyId,
    nodeId: nonEmptyId,
    artifactHash: sha256Schema,
    sourceHash: sha256Schema,
    sourceBytes: z.number().int().min(1).max(COMPUTE_HARD_LIMITS.sourceBytes),
    capabilities: z.array(computeCapabilitySchema).max(32),
    // Optional for v1 artifacts created before domain policy became part of
    // the immutable identity. New artifacts always persist this field.
    httpAllowedHosts: z.array(computeHttpAllowedHostSchema).max(32).optional(),
    limits: computeLimitsSchema,
    createdAt: z.string().datetime(),
  })
  .strict();

export type ComputeArtifactManifest = z.infer<typeof computeArtifactManifestSchema>;

export const computeArtifactSchema = z
  .object({
    manifest: computeArtifactManifestSchema,
    source: z.string().min(1).max(COMPUTE_HARD_LIMITS.sourceBytes),
  })
  .strict()
  .superRefine((artifact, ctx) => {
    const bytes = Buffer.byteLength(artifact.source, "utf8");
    if (bytes !== artifact.manifest.sourceBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["manifest", "sourceBytes"],
        message: `sourceBytes mismatch: manifest=${artifact.manifest.sourceBytes} actual=${bytes}`,
      });
    }
  });

export type ComputeArtifact = z.infer<typeof computeArtifactSchema>;

export const computeInvocationIdentitySchema = z
  .object({
    invocationId: nonEmptyId,
    projectId: nonEmptyId,
    endpointId: nonEmptyId,
    nodeId: nonEmptyId,
    userId: z.string().max(512).nullable().default(null),
    userRole: z.string().max(128).nullable().default(null),
    userEmail: z.string().email().max(512).nullable().optional(),
    draft: z.boolean().default(false),
  })
  .strict();

export const computeRpcGrantSchema = z
  .object({
    url: z.string().url().max(2048),
    token: z.string().min(16).max(16_384),
    // Optional for invocations created before DYP-268. New invocations always
    // include the current plan-derived ceilings so the harness can expose them
    // without decoding the signed capability token.
    budgets: computeHelperBudgetsSchema.optional(),
  })
  .strict();

export const computeInvocationSchema = z
  .object({
    protocolVersion: z.literal(COMPUTE_PROTOCOL_VERSION),
    artifactHash: sha256Schema,
    identity: computeInvocationIdentitySchema,
    limits: computeLimitsSchema,
    data: z.unknown(),
    input: z.unknown().optional(),
    automation: z.unknown().optional(),
    nodes: z.record(z.string(), z.unknown()).default({}),
    env: z.record(z.string(), z.string()).default({}),
    secrets: z.record(z.string(), z.string()).default({}),
    /**
     * Why a secret is absent, so the harness can name the fix instead of
     * handing back undefined. Names only, never values. Optional so an older
     * artifact — whose harness ignores it — keeps invoking unchanged.
     */
    secretsAccess: z
      .object({
        granted: z.boolean(),
        referenced: z.array(z.string()).default([]),
      })
      .strict()
      .optional(),
    rpc: computeRpcGrantSchema.optional(),
  })
  .strict()
  .superRefine((invocation, ctx) => {
    if (invocation.identity.nodeId.length && !invocation.identity.nodeId) return;
    if (invocation.identity.projectId.length && !invocation.identity.projectId) return;
    if (invocation.identity.endpointId.length && !invocation.identity.endpointId) return;
    if (!invocation.artifactHash) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["artifactHash"], message: "artifactHash is required" });
    }
  });

export type ComputeInvocation = z.infer<typeof computeInvocationSchema>;

export const computeLogEntrySchema = z
  .object({
    level: z.enum(["log", "warn", "error"]),
    args: z.array(z.unknown()).max(32),
  })
  .strict();

export const computeMetricsSchema = z
  .object({
    wallTimeMs: z.number().nonnegative(),
    artifactCacheHit: z.boolean(),
    responseBytes: z.number().int().nonnegative(),
  })
  .strict();

export const computeSuccessSchema = z
  .object({
    ok: z.literal(true),
    output: z.unknown(),
    logs: z.array(computeLogEntrySchema),
    metrics: computeMetricsSchema,
  })
  .strict();

/** Database diagnostics carry no raw driver message, query or credentials. */
export const computeDatabaseFailureCauseSchema = z.object({
  code: z.enum(["DB_CONNECTION_LIMIT", "DB_CONNECTION_UNAVAILABLE", "DB_POOL_TIMEOUT"]),
  origin: z.literal("infrastructure"),
  helper: z.literal("db"),
  operation: z.enum(["query", "select", "insert", "update", "delete"]),
  invocation_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
}).strict();

/** An uncaught child expectation remains a user-code failure with a cause. */
export const computeFailureCauseSchema = z
  .object({
    code: z.enum(["EXPECT_FAILED", "EXPECT_RUNTIME_REJECTED", "EXPECT_DEFINITION_INVALID"]),
    reason_code: z.enum(["expect_failed", "expectations_rejected", "expectations_invalid"]),
    expect_result: z.unknown().optional(),
  })
  .strict();

export const computeFailureSchema = z
  .object({
    ok: z.literal(false),
    error: z
      .object({
        code: z.string().min(1).max(128),
        message: z.string().min(1).max(4096),
        retryable: z.boolean(),
        cause: z.union([computeFailureCauseSchema, computeDatabaseFailureCauseSchema]).optional(),
      })
      .strict(),
    logs: z.array(computeLogEntrySchema).default([]),
    metrics: computeMetricsSchema.optional(),
  })
  .strict();

export const computeResultSchema = z.discriminatedUnion("ok", [computeSuccessSchema, computeFailureSchema]);
export type ComputeResult = z.infer<typeof computeResultSchema>;
