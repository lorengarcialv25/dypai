import type { TelegramSendAnimationParams, TelegramSendMediaResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiTelegramSendAnimationIntegration: DypaiAction<
  TelegramSendAnimationParams,
  TelegramSendMediaResponse
> = {
  key: 'telegram_send_animation',
  label: 'Telegram: Enviar Animación (GIF)',
  description: 'Envía una animación o GIF a un chat o canal de Telegram',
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
    animation: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'URL de la animación o file_id de Telegram',
    },
    caption: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Texto descriptivo de la animación',
    },
    parse_mode: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Formato del caption (MarkdownV2, HTML, Markdown)',
      default: 'MarkdownV2',
    },
  },

  api: {
    url: (params) => `https://api.telegram.org/bot${params.apiKey}/sendAnimation`,
    method: 'POST',
    headers: () => ({
      'Content-Type': 'application/json',
    }),
    body: (params) => ({
      chat_id: params.chatId,
      animation: params.animation,
      caption: params.caption,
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
        message: 'Animación enviada correctamente',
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
      description: 'Datos de la animación enviada',
    },
  },
}
