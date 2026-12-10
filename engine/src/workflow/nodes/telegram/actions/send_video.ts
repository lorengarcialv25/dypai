import type { TelegramSendVideoParams, TelegramSendMediaResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiTelegramSendVideoIntegration: DypaiAction<
  TelegramSendVideoParams,
  TelegramSendMediaResponse
> = {
  key: 'telegram_send_video',
  label: 'Telegram: Enviar Video',
  description: 'Envía un archivo de video a un chat o canal de Telegram',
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
    video: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'URL del video o file_id de Telegram',
    },
    caption: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Texto descriptivo del video',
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
    url: (params) => `https://api.telegram.org/bot${params.apiKey}/sendVideo`,
    method: 'POST',
    headers: () => ({
      'Content-Type': 'application/json',
    }),
    body: (params) => ({
      chat_id: params.chatId,
      video: params.video,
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
        message: 'Video enviado correctamente',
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
      description: 'Datos del video enviado',
    },
  },
}
