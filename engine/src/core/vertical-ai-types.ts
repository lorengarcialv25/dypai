/**
 * Internal contract with FastAPI `/internal/v1/vertical-ai/*` (DYP-562).
 *
 * Amounts sent by the engine are USD decimals. The control plane stores
 * integer micro-USD. Do not send EUR `actual_cost`.
 *
 * DYP-564 wires these types into the managed-AI gate. This file is the
 * contract only — importing it does not change funding or charging.
 *
 * A reserve replay with status settled | released | expired | reverted is
 * not a new spend authorization. DYP-564 must use
 * `isVerticalAISpendAuthorization` (status === "reserved" && allowed === true),
 * never `allowed` alone.
 */

export type VerticalAIReservationStatus =
  | "reserved"
  | "settled"
  | "released"
  | "expired"
  | "reverted";

export const VERTICAL_AI_TERMINAL_STATUSES: readonly VerticalAIReservationStatus[] = [
  "settled",
  "released",
  "expired",
  "reverted",
];

export function isVerticalAISpendAuthorization(reservation: unknown): boolean {
  if (typeof reservation !== "object" || reservation === null) return false;
  const candidate = reservation as { status?: unknown; allowed?: unknown };
  return candidate.status === "reserved" && candidate.allowed === true;
}

export type VerticalAIResourceCode = "managed_ai_runtime" | "transcription";

export interface VerticalAIReserveRequest {
  project_id?: string;
  account_id?: string;
  idempotency_key: string;
  estimated_max_provider_cost_usd: number;
  actor_id?: string;
  origin?: string;
  workflow_id?: string;
  node_id?: string;
  execution_id?: string;
  resource_code?: VerticalAIResourceCode;
  metadata?: Record<string, unknown>;
}

export interface VerticalAISettleRequest {
  project_id?: string;
  account_id?: string;
  reservation_id?: string;
  idempotency_key: string;
  provider_cost_usd: number;
  actor_id?: string;
  origin?: string;
  workflow_id?: string;
  node_id?: string;
  execution_id?: string;
  metadata?: Record<string, unknown>;
}

export interface VerticalAIReleaseRequest {
  project_id?: string;
  account_id?: string;
  reservation_id?: string;
  idempotency_key: string;
  actor_id?: string;
  origin?: string;
}

export interface VerticalAIReservation {
  id: string;
  account_id: string;
  project_id: string;
  amount_micro_usd: number;
  allocated_included_micro_usd: number;
  allocated_purchased_micro_usd: number;
  status: VerticalAIReservationStatus;
  idempotency_key: string;
  allowed?: boolean;
  reason?: string | null;
  idempotent_replay?: boolean;
}

export interface VerticalAIReserveResponse {
  allowed: boolean;
  reservation: VerticalAIReservation;
  reason?: string | null;
  idempotent_replay: boolean;
}

export interface VerticalAIMutationResponse {
  reservation: VerticalAIReservation;
  idempotent_replay: boolean;
}

export interface VerticalAIBalanceResponse {
  account: {
    id: string;
    organization_id: string;
    vertical_slug: string;
    entitlement_key: string;
    plan_tier: string;
    catalog_version: string;
    status: string;
  };
  balance: {
    included_remaining_micro_usd: number;
    purchased_remaining_micro_usd: number;
    reserved_included_micro_usd: number;
    reserved_purchased_micro_usd: number;
    included_consumed_micro_usd: number;
    purchased_consumed_micro_usd: number;
    overage_micro_usd: number;
  };
}

export interface VerticalAIClientOptions {
  apiUrl: string;
  token: string;
  projectId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}
