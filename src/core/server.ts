// HTTP server for ONE bot: chat page, API, auth by secret link, attachments and audio.
// Knows nothing about the plugin or settings.json: it gets a BotConfig and a data folder for this bot only.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUDIO_TIMEOUT_MS } from './config.ts'
import type { BotConfig } from './config.ts'
import { BotBridge, ConversationStore, VOICE_PREFIX } from './conversations.ts'
import type { Conversation, QueueItem } from './conversations.ts'
import type { OrcaClient } from './orca.ts'
import { audioFormat, transcribeAudio, UNSUPPORTED_AUDIO_EXTS } from './transcribe.ts'
import type { TranscribeParams } from './transcribe.ts'
import { UserStore } from './users.ts'
import type { User } from './users.ts'
import { extensionOf, HttpError, randomId, RateLimiter, readBody, readJsonBody, safeFilename, SECURITY_HEADERS, sendJson, sendStatic } from './util.ts'

export type BotServerDeps = {
  orca: OrcaClient
  dataDir: string // folder for this bot only: users.json, conversations/, attachments/, logs/
  getAudioKey: () => Promise<string | null> | string | null
  transcribe?: (p: TranscribeParams) => Promise<string>
  publicDir?: string
  pollMs?: number
  followCheckMs?: number
  onEvent?: (msg: string) => void // events without user text, for the plugin log
}

const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url))
const STATIC_FILES = new Set(['index.html', 'app.js', 'render.js', 'style.css', 'vendor/mermaid.min.js'])
const JSON_LIMIT = 256 * 1024
const MAX_ATTACHMENTS_PER_CONVERSATION = 200
export const MAX_QUEUE = 20 // queue items per conversation
const MAX_VOICE_CHARS = 20000 // a transcript can exceed maxMessageChars
const QUEUE_RETRY_MS = 5000 // queue stopped by the per-minute limit: try again

const IMAGE_MAGIC: Record<string, (b: Buffer) => boolean> = {
  png: (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47,
  jpg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  jpeg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  gif: (b) => b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8',
  webp: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'
}
const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

export function paths(dataDir: string) {
  return {
    users: path.join(dataDir, 'users.json'),
    conversations: path.join(dataDir, 'conversations'),
    attachments: path.join(dataDir, 'attachments'),
    log: path.join(dataDir, 'logs', 'access.jsonl')
  }
}

export class BotServer {
  cfg: BotConfig
  deps: BotServerDeps
  users: UserStore
  store: ConversationStore
  bridge: BotBridge
  server: http.Server
  private dirs: ReturnType<typeof paths>
  private msgLimiter: RateLimiter
  private uploadLimiter: RateLimiter
  private authFailLimiter = new RateLimiter(30)
  private publicDir: string
  private retryTimers = new Map<string, NodeJS.Timeout>()

  constructor(cfg: BotConfig, deps: BotServerDeps) {
    this.cfg = cfg
    this.deps = deps
    this.dirs = paths(deps.dataDir)
    fs.mkdirSync(path.dirname(this.dirs.log), { recursive: true })
    this.users = new UserStore(this.dirs.users)
    this.store = new ConversationStore(this.dirs.conversations)
    this.bridge = new BotBridge(cfg, deps.orca, this.store, {
      pollMs: deps.pollMs,
      followCheckMs: deps.followCheckMs,
      onEvent: deps.onEvent,
      onTurnEnd: (c) => this.drain(c)
    })
    this.msgLimiter = new RateLimiter(cfg.limits.messagesPerMinute)
    this.uploadLimiter = new RateLimiter(cfg.limits.messagesPerMinute * 5)
    this.publicDir = deps.publicDir ?? DEFAULT_PUBLIC_DIR
    this.server = http.createServer((req, res) => void this.handle(req, res))
    this.server.requestTimeout = 120_000
    this.server.headersTimeout = 20_000
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err)
      this.server.once('error', onError)
      this.server.listen(this.cfg.port, this.cfg.host, () => {
        this.server.off('error', onError)
        // Queues left from before (restart): they keep going out, even with no page open.
        for (const c of this.store.all()) this.drain(c)
        resolve()
      })
    })
  }

  stop(): Promise<void> {
    for (const t of this.retryTimers.values()) clearTimeout(t)
    this.retryTimers.clear()
    return new Promise((resolve) => {
      this.server.close(() => resolve())
      this.server.closeAllConnections?.()
    })
  }

  private log(entry: Record<string, unknown>): void {
    // Never: token, message text, transcript. Metadata only.
    fs.appendFile(this.dirs.log, JSON.stringify(entry) + '\n', () => {})
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const started = Date.now()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = req.method ?? 'GET'
    // Health check for monitor/tunnel: no auth, no limit, not logged, no one's data.
    if (url.pathname === '/healthz' && (method === 'GET' || method === 'HEAD')) return sendJson(res, 200, { ok: true, bot: this.cfg.name })
    let userId: string | null = null
    try {
      if (url.pathname.length > 200) throw new HttpError(404, 'Not found.')
      if (url.pathname.startsWith('/api/')) {
        const user = this.auth(req)
        userId = user.id
        await this.api(req, res, method, url.pathname, user)
      } else if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        sendStatic(res, this.publicDir, STATIC_FILES, 'index.html')
      } else if (method === 'GET' && url.pathname.startsWith('/static/')) {
        if (!sendStatic(res, this.publicDir, STATIC_FILES, url.pathname.slice('/static/'.length))) throw new HttpError(404, 'Not found.')
      } else if (url.pathname === '/favicon.ico') {
        res.writeHead(204, SECURITY_HEADERS).end()
      } else {
        throw new HttpError(404, 'Not found.')
      }
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.message })
      } else {
        this.deps.onEvent?.(`internal error in ${method} ${url.pathname}: ${(err as Error)?.message}`)
        if (!res.headersSent) sendJson(res, 500, { error: 'Internal error.' })
      }
    } finally {
      const cf = req.headers['cf-connecting-ip']
      this.log({ t: new Date().toISOString(), ip: req.socket.remoteAddress ?? null, ...(cf ? { cfIp: String(cf) } : {}), userId, method, path: url.pathname, status: res.statusCode, ms: Date.now() - started })
    }
  }

  private auth(req: http.IncomingMessage): User {
    const ip = String(req.socket.remoteAddress ?? '') + '|' + String(req.headers['cf-connecting-ip'] ?? '')
    const header = String(req.headers.authorization ?? '')
    const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header)
    const user = m ? this.users.findByToken(m[1]) : null
    if (!user) {
      if (!this.authFailLimiter.take(ip)) throw new HttpError(429, 'Too many attempts. Wait a minute.')
      throw new HttpError(401, 'Invalid or revoked link.')
    }
    return user
  }

  private summary(c: Conversation) {
    const days = this.cfg.conversations.archiveAfterDays
    const archived = days > 0 && Date.now() - Date.parse(c.lastActivityAt) > days * 86400_000
    return { id: c.id, title: c.title, createdAt: c.createdAt, lastActivityAt: c.lastActivityAt, archived, pending: !!c.pending }
  }

  private attInfo(c: Conversation, id: string) {
    const a = c.attachments.find((x) => x.id === id)
    return a ? { id: a.id, name: a.name, kind: a.kind } : { id, name: '(attachment removed)', kind: 'file' }
  }

  private queueView(c: Conversation) {
    return c.queue.map((q) => ({
      id: q.id,
      text: q.text,
      state: q.state,
      error: q.error ?? null,
      warning: q.warning ?? null,
      voice: !!q.voice,
      createdAt: q.createdAt,
      attachments: q.attachmentIds.map((id) => this.attInfo(c, id))
    }))
  }

  // Attachments tied to a queue item (not shown as "pending" and cannot go in another message).
  private reserved(c: Conversation, exceptItem?: string): Set<string> {
    return new Set(c.queue.filter((q) => q.id !== exceptItem).flatMap((q) => q.attachmentIds))
  }

  private detail(c: Conversation) {
    const reserved = this.reserved(c)
    return {
      ...this.summary(c),
      following: !!c.follow,
      botWorking: !!c.follow?.working,
      messages: c.messages.map((m) => ({ id: m.id, role: m.role, text: m.text, at: m.at, attachments: m.attachments ?? [] })),
      // Attachments uploaded but not yet used in a message (for the page to show).
      pendingAttachments: c.attachments.filter((a) => !a.messageId && !reserved.has(a.id)).map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: a.size })),
      queue: this.queueView(c),
      maxQueue: MAX_QUEUE
    }
  }

  private conv(id: string, user: User): Conversation {
    const c = this.store.getOwned(id, user.id)
    if (!c) throw new HttpError(404, 'Conversation not found.')
    return c
  }

  private checkText(text: unknown, max = this.cfg.limits.maxMessageChars): string {
    if (text !== undefined && typeof text !== 'string') throw new HttpError(400, 'Invalid text.')
    const t = String(text ?? '').replace(/\r\n/g, '\n')
    if (t.length > max) throw new HttpError(413, `Message too long (max. ${max} characters).`)
    return t
  }

  // Free attachments: they exist, are not used and are not in another queue item.
  private checkFreeAttachments(c: Conversation, ids: string[], exceptItem?: string): void {
    const reserved = this.reserved(c, exceptItem)
    for (const id of ids) {
      if (!c.attachments.some((a) => a.id === id && !a.messageId) || reserved.has(id)) throw new HttpError(400, 'Attachment not found or already used.')
    }
  }

  private checkIds(ids: unknown): string[] {
    if (ids === undefined) return []
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string')) throw new HttpError(400, 'Invalid attachmentIds.')
    if (ids.length > this.cfg.attachments.maxPerMessage) throw new HttpError(400, `At most ${this.cfg.attachments.maxPerMessage} attachments per message.`)
    return [...new Set(ids as string[])]
  }

  private begin(c: Conversation, user: User, text: string, ids: string[]): string {
    if (c.pending) throw new HttpError(409, 'The bot is still replying in this conversation.')
    if (!text.trim() && ids.length === 0) throw new HttpError(400, 'Empty message.')
    this.checkFreeAttachments(c, ids)
    if (!this.msgLimiter.take(user.id)) throw new HttpError(429, 'Too many messages. Wait a minute.')
    return this.bridge.startTurn(c, user, text, ids)
  }

  // --- Queue ---
  private enqueue(c: Conversation, text: string, ids: string[], voice = false): QueueItem {
    if (c.queue.length >= MAX_QUEUE) throw new HttpError(429, `The queue for this conversation is full (max. ${MAX_QUEUE}).`)
    if (!text.trim() && ids.length === 0) throw new HttpError(400, 'Empty message.')
    this.checkFreeAttachments(c, ids)
    const item: QueueItem = { id: randomId('q_'), text, attachmentIds: ids, state: 'queued', createdAt: new Date().toISOString(), ...(voice ? { voice: true } : {}) }
    c.queue.push(item)
    this.store.save(c)
    return item
  }

  // Why an item cannot go out (becomes an error on the item). null = it can.
  private queueProblem(c: Conversation, q: QueueItem): string | null {
    const max = q.voice ? MAX_VOICE_CHARS : this.cfg.limits.maxMessageChars
    if (q.text.length > max) return `Message too long (max. ${max} characters). Edit it before sending.`
    if (!q.text.trim() && q.attachmentIds.length === 0) return 'Empty message.'
    if (q.attachmentIds.length > this.cfg.attachments.maxPerMessage) return `At most ${this.cfg.attachments.maxPerMessage} attachments per message.`
    if (q.attachmentIds.some((id) => !c.attachments.some((a) => a.id === id && !a.messageId))) return 'Attachment not found or already used.'
    return null
  }

  private retryLater(c: Conversation): void {
    if (this.retryTimers.has(c.id)) return
    const t = setTimeout(() => {
      this.retryTimers.delete(c.id)
      this.drain(c)
    }, QUEUE_RETRY_MS)
    t.unref?.()
    this.retryTimers.set(c.id, t)
  }

  // Sends the next queue item, if the bot is free. All synchronous: the item leaves the queue and becomes
  // a message in the same save, so it is never sent twice.
  drain(c: Conversation): void {
    try {
      while (!c.pending) {
        const item = c.queue.find((q) => q.state === 'queued')
        if (!item) return
        const user = this.users.list().find((u) => u.id === c.ownerId && !u.revoked)
        if (!user) return // revoked link: the queue stops
        const problem = this.queueProblem(c, item)
        if (problem) {
          item.state = 'error'
          item.error = problem
          delete item.warning
          this.store.save(c)
          continue
        }
        if (!this.msgLimiter.take(user.id)) {
          const w = 'Messages-per-minute limit reached: it goes out as soon as allowed.'
          if (item.warning !== w) {
            item.warning = w
            this.store.save(c)
          }
          this.retryLater(c)
          return
        }
        c.queue.splice(c.queue.indexOf(item), 1)
        this.bridge.startTurn(c, user, item.text, item.attachmentIds)
      }
    } catch (err) {
      this.deps.onEvent?.(`queue failed conv=${c.id}: ${(err as Error)?.message}`)
    }
  }

  private queueItem(c: Conversation, itemId: string): QueueItem {
    const q = c.queue.find((x) => x.id === itemId)
    if (!q) throw new HttpError(404, 'Item is no longer in the queue (maybe it was already sent).')
    return q
  }

  private async queueApi(req: http.IncomingMessage, res: http.ServerResponse, method: string, c: Conversation, itemId: string | undefined): Promise<void> {
    if (!itemId && method === 'GET') return sendJson(res, 200, { queue: this.queueView(c) })
    if (!itemId && method === 'POST') {
      const body = await readJsonBody(req, JSON_LIMIT)
      const item = this.enqueue(c, this.checkText(body.text), this.checkIds(body.attachmentIds))
      this.drain(c)
      return sendJson(res, 201, { itemId: item.id, queued: c.queue.includes(item), queue: this.queueView(c) })
    }
    if (itemId && method === 'PATCH') {
      const body = await readJsonBody(req, JSON_LIMIT)
      const q = this.queueItem(c, itemId) // again after the await: it may have gone out
      if (body.move === 'up' || body.move === 'down') {
        const i = c.queue.indexOf(q)
        const j = body.move === 'up' ? i - 1 : i + 1
        if (j >= 0 && j < c.queue.length) [c.queue[i], c.queue[j]] = [c.queue[j], c.queue[i]]
      }
      if (body.text !== undefined || body.attachmentIds !== undefined) {
        const text = body.text !== undefined ? this.checkText(body.text, q.voice ? MAX_VOICE_CHARS : undefined) : q.text
        const ids = body.attachmentIds !== undefined ? this.checkIds(body.attachmentIds) : q.attachmentIds
        if (!text.trim() && ids.length === 0) throw new HttpError(400, 'Empty message.')
        this.checkFreeAttachments(c, ids, q.id)
        q.text = text
        q.attachmentIds = ids
        q.state = 'queued'
        delete q.error
        delete q.warning
      }
      this.store.save(c)
      this.drain(c)
      return sendJson(res, 200, { queue: this.queueView(c) })
    }
    if (itemId && method === 'DELETE') {
      const q = this.queueItem(c, itemId)
      c.queue.splice(c.queue.indexOf(q), 1)
      this.store.save(c)
      return sendJson(res, 200, { queue: this.queueView(c) })
    }
    throw new HttpError(405, 'Method not allowed.')
  }

  // Attached image, only for the conversation owner. Never SVG (can contain script): only the image list.
  private image(res: http.ServerResponse, c: Conversation, user: User, attId: string): void {
    const a = c.attachments.find((x) => x.id === attId)
    if (!a || a.kind !== 'image') throw new HttpError(404, 'Not found.')
    const mime = IMAGE_MIME[extensionOf(a.path)]
    const dir = path.resolve(this.dirs.attachments, user.id, c.id)
    const file = path.resolve(a.path)
    if (!mime || path.dirname(file) !== dir) throw new HttpError(404, 'Not found.')
    let data: Buffer
    try {
      data = fs.readFileSync(file)
    } catch {
      throw new HttpError(404, 'Not found.')
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': mime, 'Content-Length': data.length, 'Cache-Control': 'private, no-store' })
    res.end(data)
  }

  private async api(req: http.IncomingMessage, res: http.ServerResponse, method: string, p: string, user: User): Promise<void> {
    if (method === 'GET' && p === '/api/me') {
      const key = this.cfg.audio.enabled ? await this.deps.getAudioKey() : null
      const a = this.cfg.attachments
      return sendJson(res, 200, {
        name: user.name,
        bot: { displayName: this.cfg.displayName, welcome: this.cfg.welcome },
        limits: { maxMessageChars: this.cfg.limits.maxMessageChars, maxPerMessage: a.maxPerMessage, maxQueue: MAX_QUEUE },
        audio: { enabled: this.cfg.audio.enabled && !!key, maxSeconds: this.cfg.audio.maxSeconds, maxBytes: this.cfg.audio.maxBytes },
        images: a.images,
        files: a.files
      })
    }
    if (p === '/api/conversations') {
      if (method === 'GET') return sendJson(res, 200, { conversations: this.store.listFor(user.id).map((c) => this.summary(c)) })
      if (method === 'POST') {
        const body = await readJsonBody(req, JSON_LIMIT)
        const text = this.checkText(body.text)
        if (this.store.listFor(user.id).length >= this.cfg.limits.maxConversationsPerUser) {
          throw new HttpError(429, `Limit of ${this.cfg.limits.maxConversationsPerUser} conversations reached.`)
        }
        const c = this.store.create(user.id)
        let messageId: string | null = null
        if (text.trim()) messageId = this.begin(c, user, text, [])
        return sendJson(res, 201, { conversation: this.detail(c), messageId })
      }
      throw new HttpError(405, 'Method not allowed.')
    }
    const m = /^\/api\/conversations\/([^/]+)(?:\/(messages|attachments|audio|queue)(?:\/([^/]+))?)?$/.exec(p)
    if (!m) throw new HttpError(404, 'Not found.')
    const c = this.conv(m[1], user)
    const sub = m[2]
    const subId = m[3]
    if (sub === 'queue') return this.queueApi(req, res, method, c, subId)
    if (sub === 'attachments' && subId && method === 'GET') return this.image(res, c, user, subId)
    if (subId) throw new HttpError(404, 'Not found.')
    if (!sub && method === 'GET') {
      this.bridge.checkFollow(c)
      return sendJson(res, 200, this.detail(c))
    }
    if (sub === 'messages' && method === 'POST') {
      const body = await readJsonBody(req, JSON_LIMIT)
      const messageId = this.begin(c, user, this.checkText(body.text), this.checkIds(body.attachmentIds))
      return sendJson(res, 202, { messageId })
    }
    if (sub === 'attachments' && method === 'POST') return this.upload(req, res, c, user)
    if (sub === 'audio' && method === 'POST') return this.audio(req, res, c, user)
    throw new HttpError(405, 'Method not allowed.')
  }

  private async upload(req: http.IncomingMessage, res: http.ServerResponse, c: Conversation, user: User): Promise<void> {
    const a = this.cfg.attachments
    let name = ''
    try {
      name = decodeURIComponent(String(req.headers['x-filename'] ?? ''))
    } catch {
      throw new HttpError(400, 'Invalid file name.')
    }
    name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
    if (!name) throw new HttpError(400, 'Send the file name in the X-Filename header.')
    const ext = extensionOf(name)
    const isImage = a.images.types.includes(ext)
    const rule = isImage ? a.images : a.files.types.includes(ext) ? a.files : null
    if (!rule) throw new HttpError(415, 'File type not allowed.')
    if (!rule.enabled) throw new HttpError(415, isImage ? 'Images are disabled.' : 'Files are disabled.')
    if (c.attachments.length >= MAX_ATTACHMENTS_PER_CONVERSATION) throw new HttpError(429, 'Attachment limit for this conversation reached.')
    if (!this.uploadLimiter.take(user.id)) throw new HttpError(429, 'Too many uploads. Wait a minute.')
    const data = await readBody(req, rule.maxBytes)
    if (data.length === 0) throw new HttpError(400, 'Empty file.')
    if (isImage) {
      const ct = String(req.headers['content-type'] ?? '').toLowerCase()
      const magic = IMAGE_MAGIC[ext]
      if ((magic && !magic(data)) || (ct && ct !== 'application/octet-stream' && ct !== IMAGE_MIME[ext])) {
        throw new HttpError(415, 'The content does not look like a valid image.')
      }
    }
    // Bridge folder, never Orca's: data/<bot>/attachments/<userId>/<conversationId>/
    const dir = path.join(this.dirs.attachments, user.id, c.id)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, safeFilename(name))
    if (path.dirname(file) !== dir) throw new HttpError(400, 'Invalid file name.')
    fs.writeFileSync(file, data, { flag: 'wx' })
    const att = { id: randomId('a_'), kind: (isImage ? 'image' : 'file') as 'image' | 'file', name, path: file, size: data.length, createdAt: new Date().toISOString() }
    c.attachments.push(att)
    this.store.save(c)
    sendJson(res, 201, { attachment: { id: att.id, name: att.name, kind: att.kind, size: att.size } })
  }

  private async audio(req: http.IncomingMessage, res: http.ServerResponse, c: Conversation, user: User): Promise<void> {
    const cfg = this.cfg.audio
    if (!cfg.enabled) throw new HttpError(400, 'Voice messages are disabled.')
    const key = await this.deps.getAudioKey()
    if (!key) throw new HttpError(503, 'Voice messages unavailable: the transcription key is missing.')
    // Recorded in the browser: Content-Type only. File from the phone: name in X-Filename (the extension decides).
    let fileName = ''
    try {
      fileName = decodeURIComponent(String(req.headers['x-filename'] ?? '')).slice(0, 200)
    } catch {}
    const fmt = audioFormat(String(req.headers['content-type'] ?? ''), fileName)
    if (!fmt) {
      const old = UNSUPPORTED_AUDIO_EXTS.has(extensionOf(fileName))
      throw new HttpError(415, old ? '3GP/AMR audio is not accepted by the transcription. Use M4A, MP3, OGG, WAV or WEBM.' : 'Unsupported audio format. Use M4A, MP3, OGG, WAV or WEBM.')
    }
    if (c.queue.length >= MAX_QUEUE) throw new HttpError(429, `The queue for this conversation is full (max. ${MAX_QUEUE}).`)
    // Each transcription costs money: it counts toward the upload limit. The message to the bot counts toward the per-minute limit when it leaves the queue.
    if (!this.uploadLimiter.take(user.id)) throw new HttpError(429, 'Too many uploads. Wait a minute.')
    const data = await readBody(req, cfg.maxBytes)
    if (data.length === 0) throw new HttpError(400, 'Empty audio.')
    let transcript: string
    const startedAt = Date.now()
    try {
      transcript = await (this.deps.transcribe ?? transcribeAudio)({
        provider: cfg.provider,
        model: cfg.model,
        apiKey: key,
        audio: data,
        fileName: `voice.${fmt.ext}`,
        mimeType: fmt.mime,
        timeoutMs: AUDIO_TIMEOUT_MS,
        endpoint: cfg.endpoint || undefined
      })
    } catch (err) {
      // Only size and time go to the log, never the transcript.
      this.deps.onEvent?.(`transcription failed: ${(err as Error).message} bytes=${data.length} ms=${Date.now() - startedAt}`)
      throw new HttpError(502, 'Could not transcribe the audio. Nothing was sent to the bot. Try again or type.')
    }
    if (!transcript.trim()) throw new HttpError(422, 'Could not understand anything in the audio. Nothing was sent to the bot.')
    // Always through the queue: goes out at once if the bot is free; otherwise waits its turn (and can be edited).
    const text = `${VOICE_PREFIX} ${transcript.trim()}`.slice(0, MAX_VOICE_CHARS)
    const item = this.enqueue(c, text, [], true)
    this.drain(c)
    sendJson(res, 202, { itemId: item.id, queued: c.queue.includes(item) })
  }
}
