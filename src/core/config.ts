// Configuração de UM bot. O servidor HTTP (server.ts) recebe só isso: um bot, uma porta, uma pasta.
// Quem monta: o plugin do Orca (painel do bot) ou o modo avulso (standalone.ts + settings.json).
import { deepMerge } from './util.ts'

export type AudioProvider = 'openrouter' | 'openai'
export type FileRule = { enabled: boolean; maxBytes: number; types: string[] }

export type BotConfig = {
  id: string // chave da pasta de dados do bot
  name: string // nome do bot no Orca
  host: string
  port: number
  publicUrl: string
  displayName: string
  welcome: string
  timeoutSec: number
  limits: { maxMessageChars: number; messagesPerMinute: number; maxConversationsPerUser: number }
  conversations: { archiveAfterDays: number; autoTitle: boolean }
  audio: { enabled: boolean; maxSeconds: number; maxBytes: number; provider: AudioProvider; model: string; endpoint: string }
  attachments: { images: FileRule; files: FileRule; maxPerMessage: number }
}

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024
export const AUDIO_TIMEOUT_MS = 60_000

export const DEFAULT_VOICE_MODELS: Record<AudioProvider, string> = {
  openrouter: 'openai/whisper-large-v3',
  openai: 'gpt-transcribe'
}

export const DEFAULT_BOT: Omit<BotConfig, 'id' | 'name'> = {
  host: '127.0.0.1',
  port: 8791,
  publicUrl: '',
  displayName: '',
  welcome: 'Olá! Como posso ajudar?',
  timeoutSec: 300,
  limits: { maxMessageChars: 4000, messagesPerMinute: 6, maxConversationsPerUser: 50 },
  conversations: { archiveAfterDays: 14, autoTitle: true },
  audio: { enabled: false, maxSeconds: 120, maxBytes: 10 * 1024 * 1024, provider: 'openrouter', model: '', endpoint: '' },
  attachments: {
    images: { enabled: true, maxBytes: 8 * 1024 * 1024, types: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
    files: { enabled: true, maxBytes: 10 * 1024 * 1024, types: ['txt', 'md', 'csv', 'json', 'pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods'] },
    maxPerMessage: 5
  }
}

const clampInt = (v: unknown, min: number, max: number, dflt: number): number => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : dflt
}

const exts = (list: unknown): string[] =>
  (Array.isArray(list) ? list : String(list ?? '').split(','))
    .map((t) => String(t).trim().toLowerCase().replace(/^\./, ''))
    .filter((t) => /^[a-z0-9]{1,10}$/.test(t))

// Junta os padrões com o que veio e corrige valores fora da faixa. Lança erro para o que não dá para corrigir.
export function normalizeBot(raw: unknown, defaults: unknown = {}): BotConfig {
  const b = deepMerge(deepMerge(DEFAULT_BOT, defaults), raw) as BotConfig
  if (typeof b.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(b.id)) throw new Error('id do bot inválido (use letras, números, - e _).')
  if (typeof b.name !== 'string' || !b.name.trim()) throw new Error('Nome do bot no Orca é obrigatório.')
  const port = Number(b.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Porta inválida (1024–65535).')
  if (b.audio.provider !== 'openrouter' && b.audio.provider !== 'openai') throw new Error('audio.provider deve ser "openrouter" ou "openai".')
  if (b.audio.endpoint && !/^https?:\/\//.test(b.audio.endpoint)) throw new Error('audio.endpoint deve começar com http:// ou https://')
  const publicUrl = String(b.publicUrl || '').trim().replace(/\/+$/, '')
  if (publicUrl && !/^https?:\/\/[^\s/]+/.test(publicUrl)) throw new Error('URL pública deve começar com http:// ou https://')
  return {
    id: b.id,
    name: b.name.trim(),
    host: String(b.host || '127.0.0.1'),
    port,
    publicUrl: publicUrl || `http://127.0.0.1:${port}`,
    displayName: String(b.displayName || b.name).slice(0, 80),
    welcome: String(b.welcome ?? '').slice(0, 2000),
    timeoutSec: clampInt(b.timeoutSec, 30, 3600, 300),
    limits: {
      maxMessageChars: clampInt(b.limits.maxMessageChars, 1, 20000, 4000),
      messagesPerMinute: clampInt(b.limits.messagesPerMinute, 1, 600, 6),
      maxConversationsPerUser: clampInt(b.limits.maxConversationsPerUser, 1, 10000, 50)
    },
    conversations: { archiveAfterDays: clampInt(b.conversations.archiveAfterDays, 0, 3650, 14), autoTitle: b.conversations.autoTitle !== false },
    audio: {
      enabled: b.audio.enabled === true,
      maxSeconds: clampInt(b.audio.maxSeconds, 5, 900, 120),
      maxBytes: clampInt(b.audio.maxBytes, 1024, MAX_AUDIO_BYTES, 10 * 1024 * 1024),
      provider: b.audio.provider,
      model: String(b.audio.model ?? '').trim(),
      endpoint: String(b.audio.endpoint ?? '').trim()
    },
    attachments: {
      images: { enabled: b.attachments.images.enabled !== false, maxBytes: clampInt(b.attachments.images.maxBytes, 1024, 50 * 1024 * 1024, 8 * 1024 * 1024), types: exts(b.attachments.images.types) },
      files: { enabled: b.attachments.files.enabled !== false, maxBytes: clampInt(b.attachments.files.maxBytes, 1024, 50 * 1024 * 1024, 10 * 1024 * 1024), types: exts(b.attachments.files.types) },
      maxPerMessage: clampInt(b.attachments.maxPerMessage, 1, 20, 5)
    }
  }
}
