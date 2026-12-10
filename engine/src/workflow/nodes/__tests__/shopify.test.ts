import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { ShopifyNode } from "../shopify";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(status === 204 ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("Shopify Node", () => {
  const creds = { credentials: { accessToken: "shpat_test123" } };

  it("creates a product", async () => {
    const spy = mockFetch({ product: { id: 123, title: "T-Shirt" } });
    const ctx = mockContext(
      { resource: "product", operation: "create_product", store: "my-store", title: "T-Shirt", body_html: "<p>Nice</p>", vendor: "DYPAI", tags: "clothing,new", status: "active" },
      creds
    );
    const result = await ShopifyNode.run(ctx);
    expect(result.product.title).toBe("T-Shirt");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("my-store.myshopify.com/admin/api/2024-07/products.json");
    expect(opts.headers["X-Shopify-Access-Token"]).toBe("shpat_test123");
    const body = JSON.parse(opts.body);
    expect(body.product.title).toBe("T-Shirt");
    expect(body.product.tags).toBe("clothing,new");
  });

  it("gets products with limit", async () => {
    const spy = mockFetch({ products: [{ id: 1 }, { id: 2 }] });
    const ctx = mockContext(
      { resource: "product", operation: "get_products", store: "my-store", limit: 5 },
      creds
    );
    await ShopifyNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("limit=5");
  });

  it("creates an order with line items", async () => {
    const spy = mockFetch({ order: { id: 456, total_price: "25.00" } });
    const ctx = mockContext(
      { resource: "order", operation: "create_order", store: "my-store", line_items: [{ title: "Widget", price: "25.00", quantity: 1 }] },
      creds
    );
    const result = await ShopifyNode.run(ctx);
    expect(result.order.total_price).toBe("25.00");
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.order.line_items[0].title).toBe("Widget");
  });

  it("cancels an order", async () => {
    const spy = mockFetch({ order: { id: 456, cancelled_at: "2026-04-01" } });
    const ctx = mockContext(
      { resource: "order", operation: "cancel_order", store: "my-store", resource_id: "456" },
      creds
    );
    await ShopifyNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("/orders/456/cancel.json");
    expect(spy.mock.calls[0][1].method).toBe("POST");
  });

  it("creates a customer", async () => {
    const spy = mockFetch({ customer: { id: 789, email: "john@test.com" } });
    const ctx = mockContext(
      { resource: "customer", operation: "create_customer", store: "my-store", email: "john@test.com", first_name: "John", last_name: "Doe" },
      creds
    );
    const result = await ShopifyNode.run(ctx);
    expect(result.customer.email).toBe("john@test.com");
  });

  it("searches customers", async () => {
    const spy = mockFetch({ customers: [{ id: 1, email: "a@b.com" }] });
    const ctx = mockContext(
      { resource: "customer", operation: "search_customers", store: "my-store", query: "john" },
      creds
    );
    await ShopifyNode.run(ctx);
    expect(spy.mock.calls[0][0]).toContain("/customers/search.json");
    expect(spy.mock.calls[0][0]).toContain("query=john");
  });
});
