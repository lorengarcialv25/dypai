import type { NodeExecutionContext, DypaiAction, DypaiNodeDefinition } from "../types";
import { executeHttpAction } from "../httpExecutor";
import { executeManagedStripe } from "./managed";

// Extract all exported actions
import * as actions from "./actions";

const tools = Object.values(actions).filter(
  (a: any) => a && typeof a === "object" && "key" in a && "inputs" in a
) as DypaiAction[];

export const StripeNode: DypaiNodeDefinition = {
  type: "stripe",
  displayName: "Stripe",
  description: "Stripe payments and customers. Choose manual for your own keys or managed for DYPAI Connect (Checkout, products, prices, customers, subscriptions and charges). Managed mutations require a stable idempotency key; previews use test mode.",
  icon: "https://static.dypai.es/icons/stripe.svg",
  logo_url: "https://static.dypai.es/icons/stripe.svg",
  version: "0.0.1",
  category: "Payments",
  parameters: [
    {
      name: "connection", displayName: "Connection", type: "options", default: "manual",
      options: [{ name: "My Stripe keys", value: "manual" }, { name: "DYPAI Connect", value: "managed" }],
    },
    {
      name: "environment", displayName: "Environment", type: "options", default: "test",
      options: [{ name: "Test", value: "test" }, { name: "Live", value: "live" }],
      displayOptions: { show: { connection: ["managed"] } },
    },
    {
      name: "credential_id",
      displayName: "Stripe Credentials",
      type: "credentialsSelect",
      credentialType: "stripe",
      required: true,
      displayOptions: { show: { connection: ["manual"] } },
      description: "Select the Stripe credential you want to use.",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: tools.map((tool) => ({
        name: tool.label.replace("Stripe: ", ""),
        value: tool.key,
      })),
      required: true,
    },
    {
      name: "idempotency_key",
      displayName: "Idempotency Key",
      type: "string",
      required: false,
      description: "Required for managed mutations; optional with manual credentials. Use a stable business-action key (for example, an order ID) so retries do not create duplicate charges.",
      visibility: "both",
    },
    // Inject all parameters from all actions
    ...tools.flatMap((tool) =>
      Object.entries(tool.inputs ?? {})
        .filter(([name]) => name !== "apiKey" && name !== "idempotency_key")
        .map(([name, config]) => ({
          name,
          displayName: name.charAt(0).toUpperCase() + name.slice(1).replace("_", " "),
          type: (config as any).type === "json" ? "collection" : (config as any).type,
          required: (config as any).required,
          description: (config as any).description,
          default: (config as any).default,
          displayOptions: {
            show: {
              operation: [tool.key],
            },
          },
        }))
    ),
  ],

  credentials: { type: "stripe", required: false },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, idempotency_key, connection = "manual", environment = "test", ...params } = ctx.input;

    const tool = tools.find(t => t.key === operation);
    if (!tool) throw new Error(`Operation ${operation} not found`);

    if (connection === "managed") {
      return executeManagedStripe(ctx, tool, params, environment, idempotency_key);
    }
    if (connection !== "manual") throw new Error("Invalid Stripe connection mode");

    // Credentials already resolved by the engine
    const apiKey = ctx.credentials.secretKey || ctx.credentials.apiKey || ctx.credentials.token;
    if (!apiKey) throw new Error("Stripe API Key missing. Please select a valid credential.");

    const method = tool.api
      ? (typeof tool.api.method === "function" ? tool.api.method({ ...params, apiKey }) : tool.api.method)
      : "GET";
    const shouldAttachIdempotency =
      typeof idempotency_key === "string"
      && idempotency_key.trim().length > 0
      && method !== "GET"
      && method !== "HEAD";

    return await executeHttpAction(
      tool,
      {
        ...params,
        apiKey,
        ...(shouldAttachIdempotency
          ? { __extraHeaders: { "Idempotency-Key": idempotency_key.trim() } }
          : {}),
      },
      "https://api.stripe.com",
      ctx.abortSignal
    );
  }
};
