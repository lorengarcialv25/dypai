import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Helpers ─────────────────────────────────────────────────────

// Dynamic base URL per store + custom header auth. Error format and the
// 204 -> { ok: true } behavior are preserved exactly via isError/mapResponse.
const SHOPIFY_SPEC: ConnectorSpec = {
  name: "Shopify",
  baseUrl: (creds) => `https://${creds.store}.myshopify.com/admin/api/2024-07`,
  auth: { type: "header", field: "token", name: "X-Shopify-Access-Token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    let detail: any = res.body && typeof res.body === "object" ? (res.body.errors ?? res.body) : res.body;
    if (typeof detail === "object") detail = JSON.stringify(detail);
    return `Shopify API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 ? { ok: true } : body),
};

async function shopifyApi(store: string, token: string, method: string, path: string, body?: any, params?: Record<string, string>): Promise<any> {
  return callConnector(SHOPIFY_SPEC, { method, path, body, query: params }, { store, token });
}

// ─── Node Definition ─────────────────────────────────────────────

export const ShopifyNode = defineNode({
  type: "shopify",
  displayName: "Shopify",
  description: "Manage products, orders, customers, and inventory on Shopify.",
  icon: "https://static.dypai.es/icons/shopify.svg",
  logo_url: "https://static.dypai.es/icons/shopify.svg",
  color: "#96BF48",
  version: "1.0.0",
  category: "Ecommerce",
  callableByAgent: true,

  credentials: { type: "shopify", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Product", value: "product" },
        { name: "Order", value: "order" },
        { name: "Customer", value: "customer" },
      ],
      default: "product",
      required: true,
    },
    // ── Product operations ────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_product" },
        { name: "Get", value: "get_product" },
        { name: "Get Many", value: "get_products" },
        { name: "Update", value: "update_product" },
        { name: "Delete", value: "delete_product" },
      ],
      default: "get_products",
      required: true,
      displayOptions: { show: { resource: ["product"] } },
    },
    // ── Order operations ──────────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_order" },
        { name: "Get", value: "get_order" },
        { name: "Get Many", value: "get_orders" },
        { name: "Cancel", value: "cancel_order" },
        { name: "Close", value: "close_order" },
      ],
      default: "get_orders",
      required: true,
      displayOptions: { show: { resource: ["order"] } },
    },
    // ── Customer operations ───────────────────────────────
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create", value: "create_customer" },
        { name: "Get", value: "get_customer" },
        { name: "Get Many", value: "get_customers" },
        { name: "Update", value: "update_customer" },
        { name: "Search", value: "search_customers" },
        { name: "Delete", value: "delete_customer" },
      ],
      default: "get_customers",
      required: true,
      displayOptions: { show: { resource: ["customer"] } },
    },
    // ── Params ───────────────────────────────────────────
    {
      name: "store",
      displayName: "Store Name",
      type: "string",
      required: true,
      description: "Your Shopify store subdomain (e.g. 'my-store' from my-store.myshopify.com).",
    },
    {
      name: "resource_id",
      displayName: "Resource ID",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["get_product", "update_product", "delete_product", "get_order", "cancel_order", "close_order", "get_customer", "update_customer", "delete_customer"] } },
    },
    {
      name: "title",
      displayName: "Title",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_product"] } },
    },
    {
      name: "body_html",
      displayName: "Description (HTML)",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_product", "update_product"] } },
    },
    {
      name: "vendor",
      displayName: "Vendor",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_product", "update_product"] } },
    },
    {
      name: "product_type",
      displayName: "Product Type",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_product", "update_product"] } },
    },
    {
      name: "tags",
      displayName: "Tags",
      type: "string",
      required: false,
      description: "Comma-separated tags.",
      displayOptions: { show: { operation: ["create_product", "update_product"] } },
    },
    {
      name: "status",
      displayName: "Status",
      type: "options",
      options: [
        { name: "Active", value: "active" },
        { name: "Draft", value: "draft" },
        { name: "Archived", value: "archived" },
      ],
      default: "active",
      displayOptions: { show: { operation: ["create_product", "update_product", "get_products"] } },
    },
    // ── Customer params ──────────────────────────────────
    {
      name: "email",
      displayName: "Email",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_customer"] } },
    },
    {
      name: "first_name",
      displayName: "First Name",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_customer", "update_customer"] } },
    },
    {
      name: "last_name",
      displayName: "Last Name",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_customer", "update_customer"] } },
    },
    {
      name: "phone",
      displayName: "Phone",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_customer", "update_customer"] } },
    },
    // ── Order params ─────────────────────────────────────
    {
      name: "line_items",
      displayName: "Line Items",
      type: "json",
      required: true,
      description: 'Array of items: [{"variant_id": 123, "quantity": 1}] or [{"title": "Custom", "price": "10.00", "quantity": 1}]',
      displayOptions: { show: { operation: ["create_order"] } },
    },
    {
      name: "customer_id",
      displayName: "Customer ID",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create_order"] } },
    },
    {
      name: "query",
      displayName: "Search Query",
      type: "string",
      required: true,
      description: "Search by name or email.",
      displayOptions: { show: { operation: ["search_customers"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 20,
      displayOptions: { show: { operation: ["get_products", "get_orders", "get_customers"] } },
    },
    {
      name: "order_status",
      displayName: "Order Status",
      type: "options",
      options: [
        { name: "Any", value: "any" },
        { name: "Open", value: "open" },
        { name: "Closed", value: "closed" },
        { name: "Cancelled", value: "cancelled" },
      ],
      default: "any",
      displayOptions: { show: { operation: ["get_orders"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, store, resource_id } = ctx.input;
    const token = ctx.credentials.accessToken || ctx.credentials.token || ctx.credentials.apiKey || "";

    switch (operation) {
      // ── Products ─────────────────────────────────────────
      case "create_product": {
        const product: any = { title: ctx.input.title };
        if (ctx.input.body_html) product.body_html = ctx.input.body_html;
        if (ctx.input.vendor) product.vendor = ctx.input.vendor;
        if (ctx.input.product_type) product.product_type = ctx.input.product_type;
        if (ctx.input.tags) product.tags = ctx.input.tags;
        if (ctx.input.status) product.status = ctx.input.status;
        return shopifyApi(store, token, "POST", "/products.json", { product });
      }
      case "get_product":
        return shopifyApi(store, token, "GET", `/products/${resource_id}.json`);
      case "get_products":
        return shopifyApi(store, token, "GET", "/products.json", undefined, {
          limit: String(ctx.input.limit || 20),
          ...(ctx.input.status ? { status: ctx.input.status } : {}),
        });
      case "update_product": {
        const product: any = {};
        if (ctx.input.title) product.title = ctx.input.title;
        if (ctx.input.body_html) product.body_html = ctx.input.body_html;
        if (ctx.input.vendor) product.vendor = ctx.input.vendor;
        if (ctx.input.tags) product.tags = ctx.input.tags;
        if (ctx.input.status) product.status = ctx.input.status;
        return shopifyApi(store, token, "PUT", `/products/${resource_id}.json`, { product });
      }
      case "delete_product":
        return shopifyApi(store, token, "DELETE", `/products/${resource_id}.json`);

      // ── Orders ───────────────────────────────────────────
      case "create_order": {
        const lineItems = typeof ctx.input.line_items === "string" ? JSON.parse(ctx.input.line_items) : ctx.input.line_items;
        const order: any = { line_items: lineItems };
        if (ctx.input.customer_id) order.customer = { id: Number(ctx.input.customer_id) };
        return shopifyApi(store, token, "POST", "/orders.json", { order });
      }
      case "get_order":
        return shopifyApi(store, token, "GET", `/orders/${resource_id}.json`);
      case "get_orders":
        return shopifyApi(store, token, "GET", "/orders.json", undefined, {
          limit: String(ctx.input.limit || 20),
          status: ctx.input.order_status || "any",
        });
      case "cancel_order":
        return shopifyApi(store, token, "POST", `/orders/${resource_id}/cancel.json`);
      case "close_order":
        return shopifyApi(store, token, "POST", `/orders/${resource_id}/close.json`);

      // ── Customers ────────────────────────────────────────
      case "create_customer": {
        const customer: any = { email: ctx.input.email };
        if (ctx.input.first_name) customer.first_name = ctx.input.first_name;
        if (ctx.input.last_name) customer.last_name = ctx.input.last_name;
        if (ctx.input.phone) customer.phone = ctx.input.phone;
        return shopifyApi(store, token, "POST", "/customers.json", { customer });
      }
      case "get_customer":
        return shopifyApi(store, token, "GET", `/customers/${resource_id}.json`);
      case "get_customers":
        return shopifyApi(store, token, "GET", "/customers.json", undefined, { limit: String(ctx.input.limit || 20) });
      case "update_customer": {
        const customer: any = {};
        if (ctx.input.first_name) customer.first_name = ctx.input.first_name;
        if (ctx.input.last_name) customer.last_name = ctx.input.last_name;
        if (ctx.input.email) customer.email = ctx.input.email;
        if (ctx.input.phone) customer.phone = ctx.input.phone;
        return shopifyApi(store, token, "PUT", `/customers/${resource_id}.json`, { customer });
      }
      case "search_customers":
        return shopifyApi(store, token, "GET", "/customers/search.json", undefined, { query: ctx.input.query });
      case "delete_customer":
        return shopifyApi(store, token, "DELETE", `/customers/${resource_id}.json`);

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "Invalid Shopify access token. Check your credentials.";
    if (msg.includes("404")) return "Resource not found. Check the ID and store name.";
    return msg;
  },
});
