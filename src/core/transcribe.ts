// Transcrição de áudio, como no orca-telegram-bridge: POST multipart feito à mão para um endpoint
// compatível com OpenAI `/audio/transcriptions` (campos file, model, response_format=json), resposta `{ text }`.
import http from 'node:http'
import https from 'node:https'
import { DEFAULT_VOICE_MODELS } from './config.ts'
import type { AudioProvider } from './config.ts'

const PROVIDER_URLS: Record<AudioProvider, string> = {
  openrouter: 'https://openrouter.ai/api/v1/audio/transcriptions',
  openai: 'https://api.openai.com/v1/audio/transcriptions'
}

export type TranscribeParams = {
  provider: AudioProvider
  model: string // '' = padrão do provedor
  apiKey: string
  audio: Buffer
  fileName: string
  mimeType: string
  timeoutMs: number
  endpoint?: string // substitui a URL do provedor (testes ou outro serviço compatível)
}

function multipartBody(fields: Record<string, string>, file: { field: string; fileName: string; mimeType: string; data: Buffer }) {
  const boundary = `----OrcaHttpBridge${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const chunks: Buffer[] = []
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8'))
  }
  const fileName = file.fileName.replace(/["\r\n\\]/g, '_')
  const mime = file.mimeType.replace(/[\r\n]/g, '')
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`, 'utf8'))
  chunks.push(file.data)
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'))
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}

// Mensagem curta do erro do provedor, sem a chave.
function reason(raw: string, apiKey: string): string {
  let text = raw
  try {
    const p = JSON.parse(raw)
    text = p?.error?.message ?? (typeof p?.error === 'string' ? p.error : p?.message) ?? raw
  } catch {}
  text = String(text).replace(/\s+/g, ' ').trim().slice(0, 200)
  return apiKey ? text.split(apiKey).join('<redacted>') : text
}

export function transcribeAudio(p: TranscribeParams): Promise<string> {
  const url = new URL(p.endpoint || PROVIDER_URLS[p.provider])
  const model = p.model.trim() || DEFAULT_VOICE_MODELS[p.provider]
  const { body, contentType } = multipartBody({ model, response_format: 'json' }, { field: 'file', fileName: p.fileName, mimeType: p.mimeType, data: p.audio })
  const secure = url.protocol === 'https:'
  const request: typeof https.request = secure ? https.request : http.request
  return new Promise<string>((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname,
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: { Authorization: `Bearer ${p.apiKey}`, 'Content-Type': contentType, 'Content-Length': body.length }
      },
      (res) => {
        const status = res.statusCode ?? 0
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size < 1024 * 1024) chunks.push(c)
        })
        res.on('error', (e) => reject(new Error(`resposta do provedor falhou: ${e.message}`)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (status < 200 || status >= 300) return reject(new Error(`provedor respondeu ${status}: ${reason(raw, p.apiKey)}`))
          try {
            const text = JSON.parse(raw)?.text
            if (typeof text !== 'string') return reject(new Error('provedor não devolveu texto'))
            resolve(text.trim())
          } catch {
            reject(new Error('provedor não devolveu JSON'))
          }
        })
      }
    )
    req.setTimeout(p.timeoutMs, () => req.destroy(new Error(`tempo esgotado (${p.timeoutMs} ms)`)))
    req.on('error', (e) => reject(new Error(`falha ao chamar o provedor: ${e.message}`)))
    req.end(body)
  })
}
