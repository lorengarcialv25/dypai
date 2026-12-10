import type { TelegramAction } from '../types'

export const dypaiTelegramOnMessageTrigger: TelegramAction = {
  key: 'telegram_on_message',
  label: 'Telegram: Al recibir mensaje',
  description: 'Se activa cuando el bot recibe un nuevo mensaje',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Token del bot de Telegram',
    },
    updates: {
      type: 'string', // multiOptions en el front
      required: true,
      visibility: 'both',
      description: 'Tipos de eventos a escuchar',
      default: 'message',
    },
  },

  api: {
    url: (params) => `https://api.telegram.org/bot${params.apiKey}/setWebhook`,
    method: 'POST',
    headers: () => ({
      'Content-Type': 'application/json',
    }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any;
    return {
      success: data.ok,
      output: {
        message: data.description || 'Webhook configurado correctamente',
        data: data.result
      }
    };
  }
}
