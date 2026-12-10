import type { TelegramSendPhotoParams, TelegramSendPhotoResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiTelegramSendPhotoIntegration: DypaiAction<
  TelegramSendPhotoParams,
  TelegramSendPhotoResponse
> = {
  key: 'telegram_send_photo',
  label: 'Telegram: Enviar Foto',
  description: 'Envía una imagen a un chat o canal de Telegram',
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
    photo: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'URL de la foto o file_id de Telegram',
    },
    caption: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Texto descriptivo de la foto',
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
    url: (params) => `https://api.telegram.org/bot${params.apiKey}/sendPhoto`,
    method: 'POST',
    headers: () => ({
      'Content-Type': 'application/json',
    }),
    body: (params) => ({
      chat_id: params.chatId,
      photo: params.photo,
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
        message: 'Foto enviada correctamente',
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
      description: 'Datos de la foto enviada',
    },
  },
}
