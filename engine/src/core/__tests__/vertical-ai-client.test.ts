import { describe, expect, test } from "bun:test";
import {
  getVerticalAIBalance,
  reserveVerticalAI,
  settleVerticalAI,
  verticalAIBaseUrl,
  VerticalAIClientError,
} from "../vertical-ai-client";
import {
  isVerticalAISpendAuthorization,
  type VerticalAIReservation,
} from "../vertical-ai-types";

function fakeFetch(handler: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>): typeof fetch {
  return Object.assign(handler, { preconnect: fetch.preconnect });
}

const options = {
  apiUrl: "http://dypai-core-api-svc",
  token: "engine-key",
  projectId: "project-a",
};

describe("vertical AI bag client", () => {
  test("talks to the internal control-plane contract", () => {
    expect(verticalAIBaseUrl("http://dypai-core-api-svc/")).toBe(
      "http://dypai-core-api-svc/internal/v1/vertical-ai",
    );
  });

  test("reserve sends engine service key and project scope", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      calls.push({ url: String(url), init: init || {} });
      return Response.json({
        allowed: true,
        idempotent_replay: false,
        reservation: {
          id: "res-1",
          account_id: "acc-1",
          project_id: "project-a",
          amount_micro_usd: 1000,
          allocated_included_micro_usd: 1000,
          allocated_purchased_micro_usd: 0,
          status: "reserved",
          allowed: true,
          idempotency_key: "k1",
        },
      });
    });

    const result = await reserveVerticalAI(
      { ...options, fetchImpl },
      { idempotency_key: "k1", estimated_max_provider_cost_usd: 0.001 },
    );

    expect(result.allowed).toBe(true);
    expect(isVerticalAISpendAuthorization(result.reservation)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://dypai-core-api-svc/internal/v1/vertical-ai/reserve");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer engine-key");
    expect(headers["X-Project-Id"]).toBe("project-a");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      idempotency_key: "k1",
      estimated_max_provider_cost_usd: 0.001,
      project_id: "project-a",
    });
  });

  test("settle sends provider_cost_usd and not a EUR cost field", async () => {
    const fetchImpl = fakeFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.provider_cost_usd).toBe(0.0123);
      expect(body.actual_cost).toBeUndefined();
      return Response.json({
        idempotent_replay: false,
        reservation: {
          id: "res-1",
          account_id: "acc-1",
          project_id: "project-a",
          amount_micro_usd: 12300,
          allocated_included_micro_usd: 12300,
          allocated_purchased_micro_usd: 0,
          status: "settled",
          idempotency_key: "k1",
        },
      });
    });

    const result = await settleVerticalAI(
      { ...options, fetchImpl },
      { idempotency_key: "k1", provider_cost_usd: 0.0123, reservation_id: "res-1" },
    );
    expect(result.reservation.status).toBe("settled");
  });

  test("accepts reverted status and does not treat terminal replay as spend", async () => {
    const fetchImpl = fakeFetch(async () =>
      Response.json({
        allowed: false,
        idempotent_replay: true,
        reservation: {
          id: "res-1",
          account_id: "acc-1",
          project_id: "project-a",
          amount_micro_usd: 100000,
          allocated_included_micro_usd: 100000,
          allocated_purchased_micro_usd: 0,
          status: "reverted",
          allowed: false,
          idempotency_key: "k1",
          idempotent_replay: true,
        },
      }));

    const result = await reserveVerticalAI(
      { ...options, fetchImpl },
      { idempotency_key: "k1", estimated_max_provider_cost_usd: 0.1 },
    );
    const reservation: VerticalAIReservation = result.reservation;
    expect(reservation.status).toBe("reverted");
    expect(result.allowed).toBe(false);
    expect(result.idempotent_replay).toBe(true);
    expect(isVerticalAISpendAuthorization(reservation)).toBe(false);
    expect(
      isVerticalAISpendAuthorization({ status: "reserved", allowed: true }),
    ).toBe(true);
    expect(
      isVerticalAISpendAuthorization({ status: "reserved", allowed: false }),
    ).toBe(false);
  });

  const invalidAuthorizations: Array<[string, unknown]> = [
    ["missing permission", { status: "reserved" }],
    ["denied permission", { status: "reserved", allowed: false }],
    ["string permission", { status: "reserved", allowed: "true" }],
    ["numeric permission", { status: "reserved", allowed: 1 }],
    ["missing status", { allowed: true }],
    ["unknown status", { status: "unknown", allowed: true }],
    ["settled status", { status: "settled", allowed: true }],
    ["released status", { status: "released", allowed: true }],
    ["expired status", { status: "expired", allowed: true }],
    ["reverted status", { status: "reverted", allowed: true }],
    ["empty object", {}],
    ["null reservation", null],
    ["missing reservation", undefined],
  ];

  test.each(invalidAuthorizations)("denies spend for %s", (_label, reservation) => {
    expect(isVerticalAISpendAuthorization(reservation)).toBe(false);
  });

  test("fails closed when the control plane rejects the call", async () => {
    const fetchImpl = fakeFetch(async () =>
      Response.json({ detail: "project is not authorized" }, { status: 403 }));

    await expect(getVerticalAIBalance({ ...options, fetchImpl })).rejects.toBeInstanceOf(
      VerticalAIClientError,
    );
  });
});
