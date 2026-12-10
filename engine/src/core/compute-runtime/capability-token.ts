import jwt from "jsonwebtoken";
import { z } from "zod";
import { currentAIBillingOrigin } from "../ai-billing-origin";
import {
  COMPUTE_PROTOCOL_VERSION,
  computeCapabilitySchema,
  computeHelperBudgetsSchema,
  computeHttpAllowedHostSchema,
} from "./contracts";

const TOKEN_ISSUER = "dypai-compute";
const TOKEN_AUDIENCE = "dypai-compute-rpc";
const MAX_TTL_SECONDS = 300;

export const computeRpcBudgetsSchema = computeHelperBudgetsSchema;

const claimsSchema = z
  .object({
    compute_rpc: z.literal(true),
    protocolVersion: z.literal(COMPUTE_PROTOCOL_VERSION),
    projectId: z.string().min(1).max(256),
    endpointId: z.string().min(1).max(256),
    nodeId: z.string().min(1).max(256),
    artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
    invocationId: z.string().min(1).max(256),
    requestId: z.string().min(1).max(256).nullable().default(null),
    userId: z.string().max(512).nullable(),
    userRole: z.string().max(128).nullable(),
    aiBillingOrigin: z.enum(["mcp", "debug"]).optional(),
    capabilities: z.array(computeCapabilitySchema).max(32),
    httpAllowedHosts: z.array(computeHttpAllowedHostSchema).max(32).default([]),
    budgets: computeRpcBudgetsSchema,
    depth: z.number().int().min(0).max(32),
    iss: z.literal(TOKEN_ISSUER),
    aud: z.union([z.literal(TOKEN_AUDIENCE), z.array(z.literal(TOKEN_AUDIENCE))]),
    iat: z.number().int(),
    exp: z.number().int(),
    jti: z.string().min(1),
  })
  .passthrough();

export type ComputeCapabilityClaims = z.infer<typeof claimsSchema>;

export interface CreateComputeCapabilityTokenInput {
  projectId: string;
  endpointId: string;
  nodeId: string;
  artifactHash: string;
  invocationId: string;
  requestId?: string | null;
  userId?: string | null;
  userRole?: string | null;
  capabilities: Array<z.infer<typeof computeCapabilitySchema>>;
  httpAllowedHosts?: string[];
  budgets: z.infer<typeof computeRpcBudgetsSchema>;
  depth?: number;
  ttlSeconds?: number;
}

export interface ExpectedComputeIdentity {
  projectId: string;
  endpointId: string;
  nodeId: string;
  invocationId: string;
}

/**
 * Reads only the routing key from an unverified token. Callers MUST load the
 * project secret and run verifyComputeCapabilityToken before trusting it.
 */
export function peekComputeCapabilityProjectId(token: string): string | null {
  const decoded = jwt.decode(token);
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
  const projectId = decoded.projectId;
  return typeof projectId === "string" && projectId.length > 0 && projectId.length <= 256
    ? projectId
    : null;
}

const requireStrongSecret = (secret: string) => {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("Compute capability signing secret must contain at least 32 characters");
  }
};

export function createComputeCapabilityToken(secret: string, input: CreateComputeCapabilityTokenInput): string {
  requireStrongSecret(secret);
  const ttlSeconds = Math.max(1, Math.min(MAX_TTL_SECONDS, Math.trunc(input.ttlSeconds || 60)));
  const now = Math.floor(Date.now() / 1000);
  const capabilities = [...new Set(input.capabilities)].sort();
  const httpAllowedHosts = [...new Set(input.httpAllowedHosts || [])]
    .map((host) => computeHttpAllowedHostSchema.parse(host))
    .sort();
  computeRpcBudgetsSchema.parse(input.budgets);

  return jwt.sign(
    {
      compute_rpc: true,
      protocolVersion: COMPUTE_PROTOCOL_VERSION,
      projectId: input.projectId,
      endpointId: input.endpointId,
      nodeId: input.nodeId,
      artifactHash: input.artifactHash,
      invocationId: input.invocationId,
      requestId: input.requestId?.trim() || null,
      userId: input.userId ?? null,
      userRole: input.userRole ?? null,
      aiBillingOrigin: currentAIBillingOrigin(),
      capabilities,
      httpAllowedHosts,
      budgets: input.budgets,
      depth: input.depth ?? 0,
    },
    secret,
    {
      algorithm: "HS256",
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
      expiresIn: ttlSeconds,
      jwtid: crypto.randomUUID(),
    },
  );
}

export function verifyComputeCapabilityToken(
  secret: string,
  token: string,
  expected?: ExpectedComputeIdentity,
): ComputeCapabilityClaims {
  requireStrongSecret(secret);
  const decoded = jwt.verify(token, secret, {
    algorithms: ["HS256"],
    issuer: TOKEN_ISSUER,
    audience: TOKEN_AUDIENCE,
    maxAge: `${MAX_TTL_SECONDS}s`,
  });
  const claims = claimsSchema.parse(decoded);
  if (claims.exp - claims.iat > MAX_TTL_SECONDS) throw new Error("Compute capability token TTL exceeds policy");
  if (expected) {
    for (const field of ["projectId", "endpointId", "nodeId", "invocationId"] as const) {
      if (claims[field] !== expected[field]) throw new Error(`Compute capability identity mismatch: ${field}`);
    }
  }
  return claims;
}

export function requireComputeCapability(
  claims: ComputeCapabilityClaims,
  capability: z.infer<typeof computeCapabilitySchema>,
): void {
  if (!claims.capabilities.includes(capability)) {
    throw new Error(`Compute capability denied: ${capability}`);
  }
}
