import type { TelegramSendMessageParams, TelegramSendMessageResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiTelegramSendMessageIntegration: DypaiAction<
  TelegramSendMessageParams,
  TelegramSendMessageResponse
> = {
  key: 'telegram_send_message',
  label: 'Telegram: Enviar Mensaje',
  description: 'Envía un mensaje de texto a un chat o canal de Telegram',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Token del bot de Telegram (ej: 123456:ABC-DEF...)',
    },
    chatId: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'ID del chat o nombre del canal (ej: @mi_canal o 12345678)',
    },
    text: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Contenido del mensaje a enviar',
    },
    parse_mode: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Formato del mensaje (MarkdownV2, HTML, Markdown)',
      default: 'MarkdownV2',
    },
  },

  api: {
    url: (params) => `https://api.telegram.org/bot${params.apiKey}/sendMessage`,
    method: 'POST',
    headers: () => ({
      'Content-Type': 'application/json',
    }),
    body: (params) => ({
      chat_id: params.chatId,
      text: params.text,
      parse_mode: params.parse_mode,
    }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    if (!data.ok) {
      throw new Error(`Telegram Error: ${data.description}`)
    }
    return {
      success: true,
      output: {
        message: 'Mensaje enviado correctamente',
        data: data.result,
      },
    }
  },

  outputs: {
    message: {
      type: 'string',
      description: 'Mensaje de confirmación',
    },
    data: {
      type: 'json',
      description: 'Datos del mensaje enviado',
    },
  },
}
