// Utilitários sem dependências: JSON atômico, ids, hash, mutex, rate limit e helpers HTTP.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export function randomId(prefix: string, bytes = 9): string {
  return `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`
}

export function newToken(): string {
  return crypto.randomBytes(32).toString('base64url')
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw err
  }
}

// Grava num arquivo temporário e renomeia: quem lê nunca vê um JSON pela metade.
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  // No Windows o rename falha se outro processo está com o destino aberto: tenta de novo um pouco.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (err) {
      if (i >= 5) {
        try { fs.unlinkSync(tmp) } catch {}
        throw err
      }
      const until = Date.now() + 20 * (i + 1)
      while (Date.now() < until) { /* espera curta */ }
    }
  }
}

// Nome de arquivo seguro: `<ts>-<rand>-<nome com [^A-Za-z0-9._-] -> _, máx. 80>`.
export function safeFilename(original: string, now = Date.now()): string {
  let base = path.basename(String(original || '').replace(/\\/g, '/')).replace(/[^A-Za-z0-9._-]/g, '_')
  base = base.replace(/^\.+/, '_').slice(-80) || 'arquivo'
  return `${now}-${crypto.randomBytes(4).toString('hex')}-${base}`
}

export function extensionOf(name: string): string {
  const ext = path.extname(String(name || '')).toLowerCase().replace(/^\./, '')
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : ''
}

type Plain = Record<string, unknown>
function isPlain(v: unknown): v is Plain {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// Mescla objetos (arrays e valores simples substituem).
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlain(base) || !isPlain(over)) return (over === undefined ? base : over) as T
  const out: Plain = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue
    out[k] = isPlain(out[k]) && isPlain(v) ? deepMerge(out[k], v) : v
  }
  return out as T
}

export class Mutex {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn)
    this.tail = next.catch(() => undefined)
    return next
  }
}

// Janela deslizante de 60 s por chave.
export class RateLimiter {
  private hits = new Map<string, number[]>()
  private perMinute: number
  constructor(perMinute: number) {
    this.perMinute = perMinute
  }
  take(key: string, now = Date.now()): boolean {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000)
    if (list.length >= this.perMinute) {
      this.hits.set(key, list)
      return false
    }
    list.push(now)
    this.hits.set(key, list)
    return true
  }
}

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0)
    if (declared > maxBytes) {
      req.resume()
      reject(new HttpError(413, `Conteúdo grande demais (máx. ${maxBytes} bytes).`))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    req.on('data', (chunk: Buffer) => {
      if (failed) return
      size += chunk.length
      if (size > maxBytes) {
        failed = true
        reject(new HttpError(413, `Conteúdo grande demais (máx. ${maxBytes} bytes).`))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)) })
    req.on('error', (err) => { if (!failed) { failed = true; reject(err) } })
  })
}

export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Plain> {
  const ct = String(req.headers['content-type'] ?? '')
  if (!ct.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Use Content-Type: application/json.')
  const raw = await readBody(req, maxBytes)
  if (raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw.toString('utf8'))
    if (!isPlain(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw new HttpError(400, 'JSON inválido.')
  }
}

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()'
}

export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8'
}

// Serve só arquivos de uma lista fixa: não há caminho vindo do usuário, logo não há path traversal.
export function sendStatic(res: ServerResponse, dir: string, allowed: Set<string>, name: string): boolean {
  if (!allowed.has(name)) return false
  const file = path.join(dir, name)
  let body: Buffer
  try {
    body = fs.readFileSync(file)
  } catch {
    return false
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': STATIC_TYPES[path.extname(name)] ?? 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache'
  })
  res.end(body)
  return true
}
