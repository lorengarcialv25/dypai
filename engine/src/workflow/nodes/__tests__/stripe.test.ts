import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { StripeNode } from "../stripe";
import { mockContext } from "./helpers";

// ─── Fake fetch helper ──────────────────────────────────────────
let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  );
  return fetchSpy;
}

afterEach(() => {
  fetchSpy?.mockRestore?.();
});

// ─── Stripe fake responses ──────────────────────────────────────
const FAKE_CUSTOMER = {
  id: "cus_test_123",
  object: "customer",
  email: "test@dypai.ai",
  name: "Test User",
  created: 1700000000,
};

const FAKE_CUSTOMERS_LIST = {
  object: "list",
  data: [FAKE_CUSTOMER],
  has_more: false,
};

const FAKE_PAYMENT_INTENT = {
  id: "pi_test_456",
  object: "payment_intent",
  amount: 2000,
  currency: "eur",
  status: "requires_payment_method",
};

const FAKE_PORTAL_SESSION = {
  id: "bps_test_789",
  object: "billing_portal.session",
  customer: "cus_test_123",
  return_url: "https://example.com/account",
  url: "https://billing.stripe.com/p/session/test_789",
};

// ─── Tests ──────────────────────────────────────────────────────
describe("Stripe Node", () => {
  describe("create_customer", () => {
    it("sends correct request and maps response", async () => {
      const spy = mockFetch(FAKE_CUSTOMER);
      const ctx = mockContext(
        {
          operation: "stripe_create_customer",
          email: "test@dypai.ai",
          name: "Test User",
        },
        { credentials: { secretKey: "sk_test_fake_key" } }
      );

      const result = await StripeNode.run(ctx);

      // Verify fetch was called correctly
      expect(spy).toHaveBeenCalledTimes(1);
      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.stripe.com/v1/customers");
      expect(opts.method).toBe("POST");
      expect(opts.headers.Authorization).toBe("Bearer sk_test_fake_key");
      expect(opts.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");

      // Verify body contains form data
      expect(opts.body).toContain("email=test%40dypai.ai");
      expect(opts.body).toContain("name=Test+User");

      // Verify mapped response
      expect(result.success).toBe(true);
      expect(result.output.customer.id).toBe("cus_test_123");
      expect(result.output.metadata.email).toBe("test@dypai.ai");
    });
  });

  describe("list_customers", () => {
    it("sends GET with query parameters", async () => {
      const spy = mockFetch(FAKE_CUSTOMERS_LIST);
      const ctx = mockContext(
        {
          operation: "stripe_list_customers",
          limit: 10,
          email: "test@dypai.ai",
        },
        { credentials: { secretKey: "sk_test_fake_key" } }
      );

      const result = await StripeNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toContain("api.stripe.com/v1/customers");
      expect(url).toContain("limit=10");
      expect(url).toContain("email=test%40dypai.ai");
      expect(opts.method).toBe("GET");

      expect(result.success).toBe(true);
      expect(result.output.customers).toHaveLength(1);
      expect(result.output.metadata.has_more).toBe(false);
    });
  });

  describe("retrieve_customer", () => {
    it("sends GET with customer ID in URL", async () => {
      const spy = mockFetch(FAKE_CUSTOMER);
      const ctx = mockContext(
        {
          operation: "stripe_retrieve_customer",
          id: "cus_test_123",
        },
        { credentials: { secretKey: "sk_test_fake_key" } }
      );

      const result = await StripeNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.stripe.com/v1/customers/cus_test_123");
      expect(opts.method).toBe("GET");

      expect(result.output.metadata.id).toBe("cus_test_123");
    });
  });

  describe("create_payment_intent", () => {
    it("sends amount and currency in form body", async () => {
      const spy = mockFetch(FAKE_PAYMENT_INTENT);
      const ctx = mockContext(
        {
          operation: "stripe_create_payment_intent",
          amount: 2000,
          currency: "eur",
          customer: "cus_test_123",
          description: "Test payment",
        },
        { credentials: { secretKey: "sk_test_fake_key" } }
      );

      const result = await StripeNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.stripe.com/v1/payment_intents");
      expect(opts.method).toBe("POST");
      expect(opts.body).toContain("amount=2000");
      expect(opts.body).toContain("currency=eur");
      expect(opts.body).toContain("customer=cus_test_123");

      expect(result.output.payment_intent.id).toBe("pi_test_456");
      expect(result.output.metadata.status).toBe("requires_payment_method");
    });

    it("forwards Idempotency-Key on mutating requests when provided", async () => {
      const spy = mockFetch(FAKE_PAYMENT_INTENT);
      const ctx = mockContext(
        {
          operation: "stripe_create_payment_intent",
          amount: 2000,
          currency: "eur",
          idempotency_key: "charge-user-123",
        },
        { credentials: { secretKey: "sk_test_fake_key" } }
      );

      await StripeNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.headers["Idempotency-Key"]).toBe("charge-user-123");
    });
  });

  describe("create_billing_portal_session", () => {
    it("creates a Customer Portal session", async () => {
      const spy = mockFetch(FAKE_PORTAL_SESSION);
      const ctx = mockContext(
        {
          operation: "stripe_create_billing_portal_session",
          customer: "cus_test_123",
          return_url: "https://example.com/account",
        },
        { credentials: { secretKey: "sk_test_fake_key" } }
      );

      const result = await StripeNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.stripe.com/v1/billing_portal/sessions");
      expect(opts.method).toBe("POST");
      expect(opts.headers.Authorization).toBe("Bearer sk_test_fake_key");
      expect(opts.body).toContain("customer=cus_test_123");
      expect(opts.body).toContain("return_url=https%3A%2F%2Fexample.com%2Faccount");

      expect(result.success).toBe(true);
      expect(result.output.portal_session.id).toBe("bps_test_789");
      expect(result.output.metadata.url).toBe("https://billing.stripe.com/p/session/test_789");
    });
  });

  describe("error handling", () => {
    it("throws when no API key is provided", async () => {
      const ctx = mockContext(
        { operation: "stripe_create_customer", email: "test@test.com" },
        { credentials: {} }
      );
      expect(StripeNode.run(ctx)).rejects.toThrow("API Key missing");
    });

    it("throws on unknown operation", async () => {
      const ctx = mockContext(
        { operation: "stripe_nonexistent_action" },
        { credentials: { secretKey: "sk_test_fake" } }
      );
      expect(StripeNode.run(ctx)).rejects.toThrow("not found");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(StripeNode.type).toBe("stripe");
      expect(StripeNode.category).toBe("Payments");
      expect(StripeNode.credentials).toEqual({ type: "stripe", required: false });
      expect(StripeNode.parameters.length).toBeGreaterThan(2);
    });

    it("has operation parameter with all actions", () => {
      const opParam = StripeNode.parameters.find((p: any) => p.name === "operation");
      expect(opParam).toBeDefined();
      expect((opParam as any).options.length).toBeGreaterThan(40); // 51 Stripe actions
    });
  });
});

describe("Stripe Connect managed execution", () => {
  it("uses project-scoped Core API authority and preserves the output shape", async () => {
    const { requestConfigStorage, requestProjectIdStorage } = await import("../../../core/db");
    const spy = mockFetch({ id: "cs_managed", url: "https://checkout.stripe.com/test" });
    const ctx = mockContext({ operation: "stripe_create_checkout_session", connection: "managed", environment: "test", price_id: "price_1", mode: "payment", customer: "cus_existing", idempotency_key: "order-123" });
    const result = await requestProjectIdStorage.run("project-a", () => requestConfigStorage.run({ storage_service_role_key: "tenant-service-key" } as any, () => StripeNode.run(ctx)));
    const [url, options] = spy.mock.calls[0];
    expect(String(url)).toEndWith("/internal/v1/payments/stripe");
    expect(options.headers["X-Project-Id"]).toBe("project-a");
    expect(options.headers.Authorization).toBe("Bearer tenant-service-key");
    expect(JSON.parse(options.body)).toEqual({ operation: "stripe_create_checkout_session", environment: "test", params: { price_id: "price_1", mode: "payment", customer: "cus_existing" }, idempotency_key: "order-123" });
    expect(result.output.session.id).toBe("cs_managed");
  });

  it("rejects live calls from draft previews before any request", async () => {
    const { requestDraftModeStorage } = await import("../../../core/db");
    const spy = mockFetch({});
    await expect(requestDraftModeStorage.run(true, () => StripeNode.run(mockContext({ operation: "stripe_create_customer", connection: "managed", environment: "live" })))).rejects.toThrow("disabled in previews");
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not inherit global authority when a pooled tenant key is missing", async () => {
    const { requestConfigStorage, requestProjectIdStorage } = await import("../../../core/db");
    const spy = mockFetch({});
    await expect(requestProjectIdStorage.run("project-b", () => requestConfigStorage.run({ storage_service_role_key: "" } as any, () => StripeNode.run(mockContext({ operation: "stripe_create_customer", connection: "managed" }))))).rejects.toThrow("identity unavailable");
    expect(spy).not.toHaveBeenCalled();
  });

  it("propagates managed API errors instead of mapping them as successful objects", async () => {
    const { requestConfigStorage, requestProjectIdStorage } = await import("../../../core/db");
    mockFetch({ detail: "payments_account_not_ready" }, 409);
    await expect(requestProjectIdStorage.run("project-a", () => requestConfigStorage.run({ storage_service_role_key: "tenant-service-key" } as any, () => StripeNode.run(mockContext({ operation: "stripe_create_customer", connection: "managed" }))))).rejects.toThrow("payments_account_not_ready");
  });
});


describe("Checkout customer reuse", () => {
  it("passes the server-resolved customer without conflicting email", async () => {
    const spy = mockFetch({ id: "cs_reuse", url: "https://checkout.stripe.com/test" });
    await StripeNode.run(mockContext({
      operation: "stripe_create_checkout_session", mode: "payment", price_id: "price_unit",
      customer: "cus_existing", customer_email: "unused@example.com",
      success_url: "https://example.com/paid", cancel_url: "https://example.com/cancel",
    }, { credentials: { secretKey: "sk_test_fake_key" } }));
    const body = new URLSearchParams(String(spy.mock.calls[0][1].body));
    expect(body.get("customer")).toBe("cus_existing");
    expect(body.has("customer_email")).toBe(false);
  });
});
