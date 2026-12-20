// Audio transcription, as in orca-telegram-bridge: hand-built multipart POST to an endpoint
// compatible with OpenAI `/audio/transcriptions` (fields file, model, response_format=json), response `{ text }`.
import http from 'node:http'
import https from 'node:https'
import { DEFAULT_VOICE_MODELS } from './config.ts'
import type { AudioProvider } from './config.ts'

const PROVIDER_URLS: Record<AudioProvider, string> = {
  openrouter: 'https://openrouter.ai/api/v1/audio/transcriptions',
  openai: 'https://api.openai.com/v1/audio/transcriptions'
}

// Formats accepted by /audio/transcriptions (OpenAI: flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm).
// The provider detects the format by the file name extension, so we always send one of these.
type AudioFormat = { ext: string; mime: string }
const WEBM: AudioFormat = { ext: 'webm', mime: 'audio/webm' }
const OGG: AudioFormat = { ext: 'ogg', mime: 'audio/ogg' }
const M4A: AudioFormat = { ext: 'm4a', mime: 'audio/mp4' }
const MP4: AudioFormat = { ext: 'mp4', mime: 'audio/mp4' }
const MP3: AudioFormat = { ext: 'mp3', mime: 'audio/mpeg' }
const WAV: AudioFormat = { ext: 'wav', mime: 'audio/wav' }
const FLAC: AudioFormat = { ext: 'flac', mime: 'audio/flac' }

// By file extension (phone recorder, picked file).
// .aac (raw AAC) goes as .m4a: the provider list has no .aac, and it decodes by content.
const BY_EXT: Record<string, AudioFormat> = {
  webm: WEBM, weba: WEBM, ogg: OGG, oga: OGG, opus: OGG, m4a: M4A, mp4: MP4, aac: M4A,
  mp3: MP3, mpeg: MP3, mpga: MP3, wav: WAV, flac: FLAC
}
// By Content-Type (browser recording: Chrome/Firefox = webm/ogg, Safari = mp4).
const BY_MIME: Record<string, AudioFormat> = {
  'audio/webm': WEBM, 'video/webm': WEBM,
  'audio/ogg': OGG, 'audio/opus': OGG, 'application/ogg': OGG,
  'audio/mp4': M4A, 'audio/m4a': M4A, 'audio/x-m4a': M4A, 'video/mp4': MP4, 'audio/aac': M4A, 'audio/x-aac': M4A,
  'audio/mpeg': MP3, 'audio/mp3': MP3,
  'audio/wav': WAV, 'audio/x-wav': WAV, 'audio/wave': WAV, 'audio/vnd.wave': WAV,
  'audio/flac': FLAC, 'audio/x-flac': FLAC
}
// 3GP/AMR (old Android recorders) are not in the provider list.
export const UNSUPPORTED_AUDIO_EXTS = new Set(['3gp', '3gpp', '3g2', 'amr', 'awb'])

// Format of the uploaded audio: first by the name extension (if any), then by Content-Type.
// null = not supported.
export function audioFormat(contentType: string, fileName = ''): AudioFormat | null {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(fileName.trim())
  const ext = m ? m[1].toLowerCase() : ''
  if (UNSUPPORTED_AUDIO_EXTS.has(ext)) return null
  if (BY_EXT[ext]) return BY_EXT[ext]
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim()
  return BY_MIME[ct] ?? null
}

export type TranscribeParams = {
  provider: AudioProvider
  model: string // '' = provider default
  apiKey: string
  audio: Buffer
  fileName: string
  mimeType: string
  timeoutMs: number
  endpoint?: string // replaces the provider URL (tests or another compatible service)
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

// Short provider error message, without the key.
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
        res.on('error', (e) => reject(new Error(`provider response failed: ${e.message}`)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (status < 200 || status >= 300) return reject(new Error(`provider replied ${status}: ${reason(raw, p.apiKey)}`))
          try {
            const text = JSON.parse(raw)?.text
            if (typeof text !== 'string') return reject(new Error('provider returned no text'))
            resolve(text.trim())
          } catch {
            reject(new Error('provider did not return JSON'))
          }
        })
      }
    )
    req.setTimeout(p.timeoutMs, () => req.destroy(new Error(`timed out (${p.timeoutMs} ms)`)))
    req.on('error', (e) => reject(new Error(`failed to call the provider: ${e.message}`)))
    req.end(body)
  })
}
