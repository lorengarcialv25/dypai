import type { TelegramDeleteMessageParams, TelegramDeleteMessageResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiTelegramDeleteMessageIntegration: DypaiAction<
  TelegramDeleteMessageParams,
  TelegramDeleteMessageResponse
> = {
  key: 'telegram_delete_message',
  label: 'Telegram: Eliminar Mensaje',
  description: 'Elimina un mensaje existente en un chat o canal',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Token del bot de Telegram',
    },
    chatId: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'ID del chat o nombre del canal',
    },
    messageId: {
      type: 'number',
      required: true,
      visibility: 'both',
      description: 'ID del mensaje a eliminar',
    },
  },

  api: {
    url: (params) => `https://api.telegram.org/bot${params.apiKey}/deleteMessage`,
    method: 'POST',
    headers: () => ({
      'Content-Type': 'application/json',
    }),
    body: (params) => ({
      chat_id: params.chatId,
      message_id: params.messageId,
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
        message: 'Mensaje eliminado correctamente',
        data: {
          ok: data.ok,
          deleted: data.result,
        },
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
      description: 'Resultado de la eliminación',
    },
  },
}
