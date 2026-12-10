import type { NodeExecutionContext, DypaiAction, DypaiNodeDefinition } from "../types";
import { executeHttpAction } from "../httpExecutor";

import * as actions from "./actions";

const tools = Object.values(actions).filter(
  (a: any) => a && typeof a === "object" && "key" in a && "inputs" in a
) as DypaiAction[];

export const PolarNode: DypaiNodeDefinition = {
  type: "polar",
  displayName: "Polar",
  description: "Native DYPAI integration with Polar.sh for developer monetization: products, subscriptions, orders, customers, and checkout.",
  icon: "https://static.dypai.es/icons/polar_black.svg",
  logo_url: "https://static.dypai.es/icons/polar_black.svg",
  logo_url_dark: "https://static.dypai.es/icons/polar_white.svg",
  version: "0.0.1",
  category: "Payments",
  parameters: [
    {
      name: "credential_id",
      displayName: "Polar Credentials",
      type: "credentialsSelect",
      credentialType: "polar",
      required: true,
      description: "Select the Polar credential you want to use.",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: tools.map((tool) => ({
        name: tool.label.replace("Polar: ", ""),
        value: tool.key,
      })),
      required: true,
    },
    ...tools.flatMap((tool) =>
      Object.entries(tool.inputs ?? {})
        .filter(([name]) => name !== "apiKey")
        .map(([name, config]) => ({
          name,
          displayName: name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, " "),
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

  credentials: { type: "polar", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, ...params } = ctx.input;

    const tool = tools.find((t) => t.key === operation);
    if (!tool) throw new Error(`Operation ${operation} not found`);

    const apiKey =
      ctx.credentials?.apiKey ||
      ctx.credentials?.token ||
      ctx.credentials?.accessToken;
    if (!apiKey) throw new Error("Polar API Key missing. Please select a valid credential.");

    return await executeHttpAction(tool, { ...params, apiKey }, "https://api.polar.sh", ctx.abortSignal);
  },
};
