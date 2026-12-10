import * as triggers from "./triggers/on_message";
import type { NodeExecutionContext } from "../types";
import type { Sql } from "postgres";
import { decryptData } from "../../../core/encryption";
import { debugEventBus } from "../../../core/debugEventBus";
import { deriveTelegramSecretToken } from "../../../core/webhook-signing";
import { currentJwtSecret } from "../../../core/current-project";

// Extraer todas las acciones de trigger exportadas
const tools = Object.values(triggers).filter(
  (a: any) => a && typeof a === "object" && "key" in a && "inputs" in a
) as any[];

/**
 * Helper para resolver el bot token de Telegram.
 * activate/deactivate se llaman fuera del flujo normal (no pasan por stepExecutor),
 * así que necesitan resolver credenciales directamente.
 */
async function resolveBotToken(credentialId: string | undefined, sql: Sql): Promise<string> {
  let apiKey = process.env.TELEGRAM_BOT_TOKEN || "";
  if (credentialId) {
    const [cred] = await sql`
      SELECT data_encrypted FROM system.credentials
      WHERE id = ${credentialId} AND type = 'telegram'
    `;
    if (cred) {
      const decrypted = decryptData(cred.data_encrypted);
      apiKey = typeof decrypted === "string" ? decrypted : (decrypted.botToken || decrypted.token || decrypted.apiKey);
    }
  }
  return apiKey;
}

export const TelegramTriggerNode = {
  type: "telegram_trigger",
  displayName: "Telegram Trigger",
  description: "Inicia el flujo automáticamente cuando ocurre un evento en Telegram.",
  icon: "https://static.dypai.es/icons/telegram.svg",
  version: "0.0.1",
  category: "Triggers",
  is_trigger: true,
  requires_registration: true, // Needs to call external API (setWebhook) on startup
  credentials: { type: "telegram", required: true },
  parameters: [
    {
      name: "credential_id",
      displayName: "Credenciales de Telegram",
      type: "credentialsSelect",
      credentialType: "telegram",
      required: true,
      description: "Selecciona la credencial de Telegram que deseas usar.",
    },
    {
      name: "operation",
      displayName: "Evento",
      type: "options",
      options: tools.map((tool) => ({
        name: tool.label.replace("Telegram: ", ""),
        value: tool.key,
      })),
      default: tools[0]?.key,
      required: true,
    },
    // Inyectar parámetros específicos del trigger
    ...tools.flatMap((tool) => 
      Object.entries(tool.inputs)
        .filter(([name]) => name !== "apiKey")
        .map(([name, config]: [string, any]) => ({
          name,
          displayName: name.charAt(0).toUpperCase() + name.slice(1).replace("_", " "),
          type: config.type,
          required: config.required,
          description: config.description,
          default: config.default,
          displayOptions: {
            show: {
              operation: [tool.key]
            }
          }
        }))
    ),
  ],

  // Función especial que llama el orquestador al activar el flujo
  activate: async (input: any, context: { webhookUrl: string }, sql: Sql) => {
    const { operation, credential_id, ...params } = input;
    const tool = tools.find(t => t.key === operation);
    if (!tool) throw new Error(`Trigger ${operation} no encontrado`);

    const apiKey = await resolveBotToken(credential_id, sql);
    if (!apiKey) throw new Error("Telegram Bot Token missing.");

    const executionId = crypto.randomUUID();
    await debugEventBus.emit({
      execution_id: executionId,
      type: "trigger_received",
      msg: `Telegram trigger '${operation}' received`,
      payload: {
        trigger: "telegram",
        operation,
        has_updates: Array.isArray(params.updates),
        updates_count: Array.isArray(params.updates) ? params.updates.length : undefined,
        input_keys: Object.keys(params || {}),
      },
    });

    // Deterministic secret_token (project secret + webhook name) so the inbound
    // router can verify the X-Telegram-Bot-Api-Secret-Token header without
    // persisting anything. See core/webhook-signing.ts (M8).
    const webhookName = (context.webhookUrl || "").split("/").filter(Boolean).pop() || "";
    const secretToken = deriveTelegramSecretToken(currentJwtSecret(), webhookName);

    const response = await fetch(`https://api.telegram.org/bot${apiKey}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: context.webhookUrl,
        allowed_updates: params.updates ? [params.updates] : ["message"],
        secret_token: secretToken
      }),
    });

    const result = (await response.json()) as any;
    if (!result.ok) {
      throw new Error(`Error activando Telegram Trigger: ${result.description}`);
    }
    return result;
  },

  // Función para limpiar al desactivar el flujo
  deactivate: async (input: any, sql: Sql) => {
    const apiKey = await resolveBotToken(input.credential_id, sql);
    if (apiKey) {
      await fetch(`https://api.telegram.org/bot${apiKey}/deleteWebhook`);
    }
  },

  // El método run en un trigger se usa para procesar la data que llega del webhook
  run: async (ctx: NodeExecutionContext) => {
    const webhookData = ctx.context.initialData;
    return {
      success: true,
      output: webhookData,
    };
  }
};
