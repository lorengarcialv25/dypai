import * as actions from "./actions";
import type { NodeExecutionContext, DypaiAction, DypaiNodeDefinition, DypaiParameter } from "../types";
import { executeHttpAction } from "../httpExecutor";

// Extraer todas las acciones exportadas
const tools = Object.values(actions).filter(
  (a: any) => a && typeof a === "object" && "key" in a && "inputs" in a
) as DypaiAction[];

// Agrupar acciones por recurso
const resources: Record<string, DypaiAction[]> = {};
tools.forEach((tool) => {
  let resource = "Mensaje";
  if (tool.key.includes("photo") || tool.key.includes("video") || tool.key.includes("audio") || tool.key.includes("document") || tool.key.includes("animation")) {
    resource = "Multimedia";
  } else if (tool.key.includes("delete")) {
    resource = "Administración";
  }

  if (!resources[resource]) resources[resource] = [];
  resources[resource].push(tool);
});

const resourceParameters: DypaiParameter[] = Object.entries(resources).map(([resourceName, resourceTools]) => ({
  name: "operation",
  displayName: "Operación",
  type: "options",
  displayOptions: {
    show: {
      resource: [resourceName],
    },
  },
  options: resourceTools.map((tool) => ({
    name: tool.label.replace("Telegram: ", ""),
    value: tool.key,
  })),
  default: resourceTools[0]?.key,
  required: true,
}));

const actionParameters: DypaiParameter[] = tools.flatMap((tool) =>
  Object.entries(tool.inputs ?? {})
    .filter(([name]) => name !== "apiKey")
    .map(([name, config]) => ({
      name,
      displayName: name === "chatId" ? "ID del Chat" : (name.charAt(0).toUpperCase() + name.slice(1).replace("_", " ")),
      type: (config.type === "json" ? "collection" : config.type) as DypaiParameter["type"],
      required: config.required,
      description: config.description,
      default: config.default,
      displayOptions: {
        show: {
          operation: [tool.key]
        }
      }
    }))
);

export const TelegramNode: DypaiNodeDefinition = {
  type: "telegram",
  displayName: "Telegram",
  description: "Integración nativa de DYPAI con la API de Telegram para el envío de mensajes y archivos.",
  icon: "https://static.dypai.es/icons/telegram.svg",
  logo_url: "https://static.dypai.es/icons/telegram.svg",
  version: "0.0.1",
  category: "Communication",
  parameters: [
    {
      name: "credential_id",
      displayName: "Credenciales de Telegram",
      type: "credentialsSelect",
      credentialType: "telegram",
      required: true,
      description: "Selecciona la credencial de Telegram (Bot Token) que deseas usar.",
    },
    {
      name: "resource",
      displayName: "Recurso",
      type: "options",
      options: Object.keys(resources).map((r) => ({
        name: r,
        value: r,
      })),
      default: "Mensaje",
      required: true,
    },
    // Generar un selector de operación por cada recurso
    ...resourceParameters,
    // Inyectar todos los parámetros de todas las acciones
    ...actionParameters,
  ],

  credentials: { type: "telegram", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, ...params } = ctx.input;
    const tool = tools.find(t => t.key === operation);
    if (!tool) throw new Error(`Operación ${operation} no encontrada`);

    // Credenciales ya resueltas por el engine
    const apiKey = ctx.credentials.botToken || ctx.credentials.token || ctx.credentials.apiKey || process.env.TELEGRAM_BOT_TOKEN;
    if (!apiKey) throw new Error("Telegram Bot Token missing. Please select a valid credential.");

    const result = await executeHttpAction(tool, { ...params, apiKey }, undefined, ctx.abortSignal);

    // Telegram devuelve { ok: false, description: "..." } en errores
    if (result && !result.ok && result.description) {
      throw new Error(`Telegram Error: ${result.description}`);
    }

    return result;
  }
};
