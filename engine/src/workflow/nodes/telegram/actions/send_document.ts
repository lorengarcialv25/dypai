import type { TelegramSendDocumentParams, TelegramSendDocumentResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiTelegramSendDocumentIntegration: DypaiAction<
  TelegramSendDocumentParams,
  TelegramSendDocumentResponse
> = {
  key: 'telegram_send_document',
  label: 'Telegram: Enviar Documento',
  description: 'Envía un archivo o documento a un chat o canal de Telegram',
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
    document: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'URL del documento o file_id de Telegram',
    },
    caption: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Texto descriptivo del documento',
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
    url: (params) => `https://api.telegram.org/bot${params.apiKey}/sendDocument`,
    method: 'POST',
    headers: () => ({
      'Content-Type': 'application/json',
    }),
    body: (params) => ({
      chat_id: params.chatId,
      document: params.document,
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
        message: 'Documento enviado correctamente',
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
      description: 'Datos del documento enviado',
    },
  },
}
