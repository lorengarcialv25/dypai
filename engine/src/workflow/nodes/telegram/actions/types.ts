import type { DypaiResponse } from '../types'

// Alias para mantener compatibilidad con el código base
export type ToolResponse = DypaiResponse

export interface TelegramMessage {
  message_id: number
  from: {
    id: number
    is_bot: boolean
    first_name?: string
    username?: string
  }
  chat?: {
    id: number
    first_name?: string
    username?: string
    type?: string
  }
  date: number
  text?: string
}

export interface TelegramAudio extends TelegramMessage {
  voice: {
    duration: number
    mime_type: string
    file_id: string
    file_unique_id: string
    file_size: number
  }
}

export interface TelegramPhoto extends TelegramMessage {
  photo?: {
    file_id: string
    file_unique_id: string
    file_size: number
    width: number
    height: number
  }[]
}

export interface TelegramMedia extends TelegramMessage {
  document?: {
    file_name: string
    mime_type: string
    file_id: string
    file_unique_id: string
    file_size: number
  }
  video?: {
    duration: number
    width: number
    height: number
    file_id: string
    file_unique_id: string
  }
  animation?: {
    duration: number
    width: number
    height: number
    file_id: string
    file_unique_id: string
  }
}

export interface TelegramAuthParams {
  apiKey: string
  chatId: string
}

export interface TelegramSendMessageParams extends TelegramAuthParams {
  text: string
  parse_mode?: 'MarkdownV2' | 'HTML' | 'Markdown'
}

export interface TelegramSendPhotoParams extends TelegramAuthParams {
  photo: string
  caption?: string
  parse_mode?: 'MarkdownV2' | 'HTML' | 'Markdown'
}

export interface TelegramSendVideoParams extends TelegramAuthParams {
  video: string
  caption?: string
  parse_mode?: 'MarkdownV2' | 'HTML' | 'Markdown'
}

export interface TelegramSendAudioParams extends TelegramAuthParams {
  audio: string
  caption?: string
  parse_mode?: 'MarkdownV2' | 'HTML' | 'Markdown'
}

export interface TelegramSendAnimationParams extends TelegramAuthParams {
  animation: string
  caption?: string
  parse_mode?: 'MarkdownV2' | 'HTML' | 'Markdown'
}

export interface TelegramSendDocumentParams extends TelegramAuthParams {
  document: string
  caption?: string
  parse_mode?: 'MarkdownV2' | 'HTML' | 'Markdown'
}

export interface TelegramDeleteMessageParams extends TelegramAuthParams {
  messageId: number
}

export interface TelegramSendMessageResponse extends ToolResponse {
  output: {
    message: string
    data?: TelegramMessage
  }
}

export interface TelegramSendMediaResponse extends ToolResponse {
  output: {
    message: string
    data?: TelegramMedia
  }
}

export interface TelegramSendAudioResponse extends ToolResponse {
  output: {
    message: string
    data?: TelegramAudio
  }
}

export interface TelegramDeleteMessageResponse extends ToolResponse {
  output: {
    message: string
    data?: {
      ok: boolean
      deleted: boolean
    }
  }
}

export interface TelegramSendPhotoResponse extends ToolResponse {
  output: {
    message: string
    data?: TelegramPhoto
  }
}

export interface TelegramSendDocumentResponse extends ToolResponse {
  output: {
    message: string
    data?: TelegramMedia
  }
}

export type TelegramResponse =
  | TelegramSendMessageResponse
  | TelegramSendPhotoResponse
  | TelegramSendAudioResponse
  | TelegramSendMediaResponse
  | TelegramSendDocumentResponse
  | TelegramDeleteMessageResponse
