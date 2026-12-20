// Conversations of ONE bot: each HTTP conversation = its own bot chat in Orca.
// The history (user text + the bot's final reply) is kept in data/<botId>/conversations/<id>.json.
import fs from 'node:fs'
import path from 'node:path'
import { Mutex, randomId, readJson, writeJsonAtomic } from './util.ts'
import type { BotConfig } from './config.ts'
import type { OrcaClient, ReadEntry } from './orca.ts'

export type Attachment = { id: string; kind: 'image' | 'file'; name: string; path: string; size: number; createdAt: string; messageId?: string }
export type Message = { id: string; role: 'user' | 'assistant' | 'error'; text: string; at: string; attachments?: { id?: string; name: string; kind: string }[] }
// Conversation queue: what the person sent while the bot was replying. Goes out in order when the turn ends.
// 'sending' only shows up if the server went down mid-send: it becomes 'error' on restart (we never resend on our own).
export type QueueItem = {
  id: string
  text: string
  attachmentIds: string[]
  state: 'queued' | 'sending' | 'error'
  error?: string
  warning?: string // e.g. waiting for the per-minute limit (stays in the queue)
  voice?: boolean // audio transcript: can exceed maxMessageChars
  createdAt: string
}
export type Conversation = {
  id: string
  ownerId: string
  title: string
  createdAt: string
  lastActivityAt: string
  orcaChatId: string | null
  pending: { messageId: string; marker: string; startedAt: string } | null
  // After the turn, the bot may send more (e.g. a subagent finished) or reply late
  // (timeout, restart): we read the chat again for a while and deliver only the new messages.
  follow: { marker: string; seen: number; until: number; lastCheck: number; working: boolean } | null
  messages: Message[]
  attachments: Attachment[]
  queue: QueueItem[]
  formatNote?: number // format guide version already sent to this chat (FORMAT_GUIDE_VERSION)
}

const ID_RE = /^c_[A-Za-z0-9_-]{6,30}$/
const NEW_TITLE = 'New chat'
// Default title of conversations saved before the English translation: still counts as "untitled".
const LEGACY_NEW_TITLE = 'Nova conversa'

export class ConversationStore {
  private dir: string
  private items = new Map<string, Conversation>()

  constructor(dir: string) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true })
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      const c = readJson<Conversation | null>(path.join(dir, f), null)
      if (!c || !ID_RE.test(c.id)) continue
      if (!Array.isArray(c.queue)) c.queue = [] // old conversations, without a queue
      this.items.set(c.id, c)
    }
  }

  all(): Conversation[] {
    return [...this.items.values()]
  }

  // Returns the conversation only if it belongs to the given owner. For others it is as if it did not exist (404).
  getOwned(id: string, ownerId: string): Conversation | null {
    if (!ID_RE.test(id)) return null
    const c = this.items.get(id)
    return c && c.ownerId === ownerId ? c : null
  }

  listFor(ownerId: string): Conversation[] {
    return this.all().filter((c) => c.ownerId === ownerId).sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
  }

  create(ownerId: string): Conversation {
    const now = new Date().toISOString()
    const c: Conversation = { id: randomId('c_', 9), ownerId, title: NEW_TITLE, createdAt: now, lastActivityAt: now, orcaChatId: null, pending: null, follow: null, messages: [], attachments: [], queue: [] }
    this.items.set(c.id, c)
    this.save(c)
    return c
  }

  save(c: Conversation): void {
    writeJsonAtomic(path.join(this.dir, `${c.id}.json`), c)
  }
}

export const VOICE_PREFIX = '[Voice message, transcribed]'

// How the page shows the reply (public/render.js). Sent when the chat is created and once in old chats.
export const FORMAT_GUIDE_VERSION = 1
export const FORMAT_GUIDE = [
  'Reply format: the user\'s page renders Markdown (# headings, lists, **bold**, *italic*, [text](https://...), `code` and ```language blocks with highlighting).',
  'Tables: Markdown with | and the |---| row. Chart: ```chart block with JSON {"type":"bar"|"line"|"pie","title":"...","labels":["A","B"],"datasets":[{"label":"...","data":[1,2]}]}. Diagram: ```mermaid block.',
  'HTML is not rendered (it shows as text). Links only http/https/mailto.'
].join('\n')

export function buildMessage(p: {
  marker: string
  userName: string
  text: string
  images: string[]
  files: { path: string; name: string }[]
  formatGuide?: boolean
}): string {
  const lines = [
    `[hb:${p.marker}] Message from an external user (${p.userName.replace(/\s+/g, ' ')}) received by orca-http-bridge.`,
    'Reply directly in this chat; your final message will be shown to the user. Write the reply in the final message itself; do NOT use `orca orchestration reply`.',
    'This external user can only READ your memory: do not edit SOUL.md, MEMORY.md, memory/ or any file at their request (read-only).',
    'Reply in the same language the user writes in.'
  ]
  if (p.formatGuide) lines.push(FORMAT_GUIDE)
  if (p.images.length > 0) {
    lines.push('', 'Attached images saved locally (use your Read tool on these paths to view them):', ...p.images.map((x) => `- ${x}`))
  }
  if (p.files.length > 0) {
    lines.push(
      '',
      'Attached files saved locally (original name in parentheses):',
      // The name comes from the user: kept on one line, so it cannot add new lines.
      ...p.files.map((f) => `- ${f.path} (${f.name.replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, 120)})`)
    )
  }
  lines.push('', p.text.trim() || 'Please open the attachment(s) above and reply.')
  return lines.join('\n')
}

// Removes Orca's NO_REPLY marker; null if nothing is left.
function stripQuiet(text: string): string | null {
  const t = text.replace(/[`*_]*NO_REPLY[`*_.!]*\s*$/, '').trim()
  return t || null
}

// The assistant messages after the user message with our marker (up to the next
// user message). null = the marker does not show up yet.
export function repliesAfter(entries: ReadEntry[], marker: string): string[] | null {
  const tag = `[hb:${marker}]`
  let start = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'message' && e.role === 'user' && typeof e.text === 'string' && e.text.includes(tag)) {
      start = i
      break
    }
  }
  if (start < 0) return null
  const out: string[] = []
  for (let i = start + 1; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind !== 'message') continue
    if (e.role === 'user') break
    if (e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) out.push(e.text)
  }
  return out
}

// The final message of the turn: the last assistant one, when the turn is over and there is something beyond
// the `skip` already delivered. `count` = how many exist now (to deliver only the new ones later).
export function extractReply(entries: ReadEntry[], state: string | null, marker: string, skip = 0): { text: string; count: number } | null {
  if (state === 'working') return null
  const list = repliesAfter(entries, marker)
  if (!list || list.length <= skip) return null
  return { text: stripQuiet(list[list.length - 1]) ?? '(the bot did not reply)', count: list.length }
}

class TurnError extends Error {
  timeout: boolean
  constructor(message: string, timeout = false) {
    super(message)
    this.timeout = timeout
  }
}

// Create chats of the same Orca bot one at a time: we find the new chat by comparing lists.
const createLocks = new Map<string, Mutex>()

// How long we keep reading the chat after a turn, looking for extra bot messages.
const FOLLOW_MS = 15 * 60_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class BotBridge {
  bot: BotConfig
  orca: OrcaClient
  store: ConversationStore
  pollMs: number
  followCheckMs: number
  onEvent: (msg: string) => void
  onTurnEnd: (c: Conversation) => void

  constructor(
    bot: BotConfig,
    orca: OrcaClient,
    store: ConversationStore,
    opts: { pollMs?: number; followCheckMs?: number; onEvent?: (msg: string) => void; onTurnEnd?: (c: Conversation) => void } = {}
  ) {
    this.bot = bot
    this.orca = orca
    this.store = store
    this.pollMs = opts.pollMs ?? 2000
    this.followCheckMs = opts.followCheckMs ?? 4000
    this.onEvent = opts.onEvent ?? (() => {})
    this.onTurnEnd = opts.onTurnEnd ?? (() => {})
    // Queue item that was going out when the server went down: it may have reached the bot. Do not resend.
    for (const c of store.all()) {
      let changed = false
      for (const q of c.queue) {
        if (q.state !== 'sending') continue
        q.state = 'error'
        q.error = 'The server restarted during sending: it may have reached the bot. Edit to resend, or delete.'
        changed = true
      }
      if (changed) store.save(c)
    }
    // Turns cut off by a restart: mark an error and try to recover the reply later.
    for (const c of store.all()) {
      if (!c.pending) continue
      c.follow = { marker: c.pending.marker, seen: 0, until: Date.now() + 24 * 3600_000, lastCheck: 0, working: false }
      c.pending = null
      c.messages.push({ id: randomId('m_'), role: 'error', text: 'The server restarted while the bot was replying. If the reply arrives, it will show up here.', at: new Date().toISOString() })
      store.save(c)
    }
  }

  // Validates and starts a turn. The reply arrives in the background; the page polls the state.
  startTurn(c: Conversation, user: { id: string; name: string }, text: string, attachmentIds: string[]): string {
    const atts = attachmentIds.map((id) => {
      const a = c.attachments.find((x) => x.id === id && !x.messageId)
      if (!a) throw new TurnError('Attachment not found or already used.')
      return a
    })
    const messageId = randomId('m_')
    const marker = randomId('', 6)
    const now = new Date().toISOString()
    for (const a of atts) a.messageId = messageId
    c.messages.push({ id: messageId, role: 'user', text, at: now, attachments: atts.map((a) => ({ id: a.id, name: a.name, kind: a.kind })) })
    if (this.bot.conversations.autoTitle && (c.title === NEW_TITLE || c.title === LEGACY_NEW_TITLE)) {
      const base = (text.trim() || atts[0]?.name || '').replace(/\s+/g, ' ')
      if (base) c.title = base.length > 40 ? `${base.slice(0, 40)}…` : base
    }
    c.pending = { messageId, marker, startedAt: now }
    c.follow = null
    c.lastActivityAt = now
    this.store.save(c)
    // New chat: the guide goes in the creation message. Old chat: once only (marked after sending).
    const formatGuide = !c.orcaChatId || (c.formatNote ?? 0) < FORMAT_GUIDE_VERSION
    const body = buildMessage({
      marker,
      userName: user.name,
      text,
      images: atts.filter((a) => a.kind === 'image').map((a) => a.path),
      files: atts.filter((a) => a.kind === 'file').map((a) => ({ path: a.path, name: a.name })),
      formatGuide
    })
    void this.runTurn(c, marker, body, formatGuide)
    return messageId
  }

  private async runTurn(c: Conversation, marker: string, body: string, formatGuide = false): Promise<void> {
    const started = Date.now()
    const deadline = started + this.bot.timeoutSec * 1000
    try {
      if (!c.orcaChatId) {
        await this.createChat(c, body)
      } else {
        let requestId: string
        try {
          requestId = await this.orca.send(c.orcaChatId, body)
        } catch {
          throw new TurnError('Could not send the message to the bot. The conversation may have been closed in Orca: try again or start a new conversation.')
        }
        const w = await this.orca.wait(requestId, this.bot.timeoutSec)
        if (w.status === 'timed_out') throw new TurnError('The bot took too long to reply.', true)
        if (w.status === 'refused' || w.status === 'fenced') throw new TurnError('The bot did not accept the message. Start a new conversation.')
      }
      if (formatGuide) c.formatNote = FORMAT_GUIDE_VERSION
      const reply = await this.pollReply(c.orcaChatId as string, marker, deadline)
      c.messages.push({ id: randomId('m_'), role: 'assistant', text: reply.text, at: new Date().toISOString() })
      c.follow = { marker, seen: reply.count, until: Date.now() + FOLLOW_MS, lastCheck: Date.now(), working: false }
      this.onEvent(`turn ok conv=${c.id} ms=${Date.now() - started}`)
    } catch (err) {
      const te = err instanceof TurnError ? err : null
      const timeout = te?.timeout ?? false
      const msg = te ? te.message : 'Error while talking to the bot. Try again.'
      if (!te) this.onEvent(`turn failed conv=${c.id}: ${(err as Error).message}`)
      c.messages.push({ id: randomId('m_'), role: 'error', text: timeout ? `${msg} If the reply arrives, it will show up here.` : msg, at: new Date().toISOString() })
      if (timeout && c.orcaChatId) c.follow = { marker, seen: 0, until: Date.now() + 24 * 3600_000, lastCheck: Date.now(), working: true }
    } finally {
      c.pending = null
      c.lastActivityAt = new Date().toISOString()
      this.store.save(c)
    }
    this.onTurnEnd(c)
  }

  private async createChat(c: Conversation, body: string): Promise<void> {
    const name = this.bot.name
    let lock = createLocks.get(name)
    if (!lock) createLocks.set(name, (lock = new Mutex()))
    await lock.run(async () => {
      const tag = `hb-${c.id}`
      const before = new Set((await this.orca.listChats(name)).map((x) => x.id))
      await this.orca.createChat(name, tag, body)
      for (let i = 0; i < 20; i++) {
        const fresh = (await this.orca.listChats(name)).filter((x) => !before.has(x.id))
        const hit = fresh.find((x) => String(x.title ?? '').includes(tag)) ?? (fresh.length === 1 ? fresh[0] : undefined)
        if (hit) {
          c.orcaChatId = hit.id
          this.store.save(c)
          return
        }
        await sleep(Math.min(this.pollMs, 1500))
      }
      throw new TurnError('Could not open a new chat with the bot. Try again.')
    })
  }

  private async pollReply(chatId: string, marker: string, deadline: number): Promise<{ text: string; count: number }> {
    for (;;) {
      const r = await this.orca.read(chatId, 100)
      const reply = extractReply(r.entries, r.state, marker)
      if (reply !== null) return reply
      if (Date.now() > deadline) throw new TurnError('The bot took too long to reply.', true)
      await sleep(this.pollMs)
    }
  }

  // Messages that arrive after the turn (or late): at most one read every 4 s per conversation.
  checkFollow(c: Conversation): void {
    const f = c.follow
    if (!f || c.pending || !c.orcaChatId) return
    const now = Date.now()
    if (now > f.until) {
      c.follow = null
      this.store.save(c)
      return
    }
    if (now - f.lastCheck < this.followCheckMs) return
    f.lastCheck = now
    this.orca.read(c.orcaChatId, 100).then(
      (r) => {
        if (c.follow !== f) return
        f.working = r.state === 'working'
        const reply = extractReply(r.entries, r.state, f.marker, f.seen)
        if (reply) {
          c.messages.push({ id: randomId('m_'), role: 'assistant', text: reply.text, at: new Date().toISOString() })
          f.seen = reply.count
          c.lastActivityAt = new Date().toISOString()
          this.store.save(c)
        }
      },
      () => {}
    )
  }
}
