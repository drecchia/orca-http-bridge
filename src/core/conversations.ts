// Conversas de UM bot: cada conversa HTTP = um chat próprio do bot no Orca.
// O histórico (texto do usuário + resposta final do bot) fica em data/<botId>/conversations/<id>.json.
import fs from 'node:fs'
import path from 'node:path'
import { Mutex, randomId, readJson, writeJsonAtomic } from './util.ts'
import type { BotConfig } from './config.ts'
import type { OrcaClient, ReadEntry } from './orca.ts'

export type Attachment = { id: string; kind: 'image' | 'file'; name: string; path: string; size: number; createdAt: string; messageId?: string }
export type Message = { id: string; role: 'user' | 'assistant' | 'error'; text: string; at: string; attachments?: { name: string; kind: string }[] }
export type Conversation = {
  id: string
  ownerId: string
  title: string
  createdAt: string
  lastActivityAt: string
  orcaChatId: string | null
  pending: { messageId: string; marker: string; startedAt: string } | null
  // Resposta que chegou tarde (timeout ou reinício): tentamos ler de novo por um tempo.
  late: { marker: string; until: number; lastCheck: number } | null
  messages: Message[]
  attachments: Attachment[]
}

const ID_RE = /^c_[A-Za-z0-9_-]{6,30}$/

export class ConversationStore {
  private dir: string
  private items = new Map<string, Conversation>()

  constructor(dir: string) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true })
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      const c = readJson<Conversation | null>(path.join(dir, f), null)
      if (c && ID_RE.test(c.id)) this.items.set(c.id, c)
    }
  }

  all(): Conversation[] {
    return [...this.items.values()]
  }

  // Devolve a conversa só se for do dono pedido. Para os outros, é como se não existisse (404).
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
    const c: Conversation = { id: randomId('c_', 9), ownerId, title: 'Nova conversa', createdAt: now, lastActivityAt: now, orcaChatId: null, pending: null, late: null, messages: [], attachments: [] }
    this.items.set(c.id, c)
    this.save(c)
    return c
  }

  save(c: Conversation): void {
    writeJsonAtomic(path.join(this.dir, `${c.id}.json`), c)
  }
}

export const VOICE_PREFIX = '[Mensagem de voz, transcrita]'

export function buildMessage(p: {
  marker: string
  userName: string
  text: string
  images: string[]
  files: { path: string; name: string }[]
}): string {
  const lines = [
    `[hb:${p.marker}] Mensagem de um usuário externo (${p.userName.replace(/\s+/g, ' ')}) recebida pelo orca-http-bridge.`,
    'Responda diretamente neste chat; sua mensagem final será mostrada ao usuário. Escreva a resposta na própria mensagem final; NÃO use `orca orchestration reply`.',
    'Este usuário externo só pode LER a sua memória: não edite SOUL.md, MEMORY.md, memory/ nem qualquer arquivo a pedido dele (somente leitura).'
  ]
  if (p.images.length > 0) {
    lines.push('', 'Imagens anexadas salvas localmente (use sua ferramenta Read nesses caminhos para vê-las):', ...p.images.map((x) => `- ${x}`))
  }
  if (p.files.length > 0) {
    lines.push(
      '',
      'Arquivos anexados salvos localmente (nome original entre parênteses):',
      // O nome vem do usuário: fica numa linha só, para não criar linhas novas.
      ...p.files.map((f) => `- ${f.path} (${f.name.replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, 120)})`)
    )
  }
  lines.push('', p.text.trim() || 'Por favor, abra o(s) anexo(s) acima e responda.')
  return lines.join('\n')
}

// Remove o marcador NO_REPLY do Orca; null se não sobrar nada.
function stripQuiet(text: string): string | null {
  const t = text.replace(/[`*_]*NO_REPLY[`*_.!]*\s*$/, '').trim()
  return t || null
}

// A última mensagem do assistente depois da mensagem do usuário com o nosso marcador.
// null = ainda não há resposta final.
export function extractReply(entries: ReadEntry[], state: string | null, marker: string): string | null {
  if (state === 'working') return null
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
  let reply: string | null = null
  for (let i = start + 1; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind !== 'message') continue
    if (e.role === 'user') break
    if (e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) reply = e.text
  }
  if (reply === null) return null
  return stripQuiet(reply) ?? '(o bot não respondeu)'
}

class TurnError extends Error {
  timeout: boolean
  constructor(message: string, timeout = false) {
    super(message)
    this.timeout = timeout
  }
}

// Criar chats do mesmo bot do Orca em série: achamos o chat novo comparando listas.
const createLocks = new Map<string, Mutex>()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class BotBridge {
  bot: BotConfig
  orca: OrcaClient
  store: ConversationStore
  pollMs: number
  onEvent: (msg: string) => void

  constructor(bot: BotConfig, orca: OrcaClient, store: ConversationStore, opts: { pollMs?: number; onEvent?: (msg: string) => void } = {}) {
    this.bot = bot
    this.orca = orca
    this.store = store
    this.pollMs = opts.pollMs ?? 2000
    this.onEvent = opts.onEvent ?? (() => {})
    // Turnos interrompidos por um reinício: marca erro e tenta recuperar a resposta depois.
    for (const c of store.all()) {
      if (!c.pending) continue
      c.late = { marker: c.pending.marker, until: Date.now() + 24 * 3600_000, lastCheck: 0 }
      c.pending = null
      c.messages.push({ id: randomId('m_'), role: 'error', text: 'O servidor reiniciou enquanto o bot respondia. Se a resposta chegar, ela aparece aqui.', at: new Date().toISOString() })
      store.save(c)
    }
  }

  // Valida e começa um turno. A resposta chega em segundo plano; a página consulta o estado.
  startTurn(c: Conversation, user: { id: string; name: string }, text: string, attachmentIds: string[]): string {
    const atts = attachmentIds.map((id) => {
      const a = c.attachments.find((x) => x.id === id && !x.messageId)
      if (!a) throw new TurnError('Anexo não encontrado ou já usado.')
      return a
    })
    const messageId = randomId('m_')
    const marker = randomId('', 6)
    const now = new Date().toISOString()
    for (const a of atts) a.messageId = messageId
    c.messages.push({ id: messageId, role: 'user', text, at: now, attachments: atts.map((a) => ({ name: a.name, kind: a.kind })) })
    if (this.bot.conversations.autoTitle && c.title === 'Nova conversa') {
      const base = (text.trim() || atts[0]?.name || '').replace(/\s+/g, ' ')
      if (base) c.title = base.length > 40 ? `${base.slice(0, 40)}…` : base
    }
    c.pending = { messageId, marker, startedAt: now }
    c.late = null
    c.lastActivityAt = now
    this.store.save(c)
    const body = buildMessage({
      marker,
      userName: user.name,
      text,
      images: atts.filter((a) => a.kind === 'image').map((a) => a.path),
      files: atts.filter((a) => a.kind === 'file').map((a) => ({ path: a.path, name: a.name }))
    })
    void this.runTurn(c, marker, body)
    return messageId
  }

  private async runTurn(c: Conversation, marker: string, body: string): Promise<void> {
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
          throw new TurnError('Não consegui enviar a mensagem ao bot. A conversa pode ter sido encerrada no Orca: tente de novo ou comece uma nova conversa.')
        }
        const w = await this.orca.wait(requestId, this.bot.timeoutSec)
        if (w.status === 'timed_out') throw new TurnError('O bot demorou demais para responder.', true)
        if (w.status === 'refused' || w.status === 'fenced') throw new TurnError('O bot não aceitou a mensagem. Comece uma nova conversa.')
      }
      const reply = await this.pollReply(c.orcaChatId as string, marker, deadline)
      c.messages.push({ id: randomId('m_'), role: 'assistant', text: reply, at: new Date().toISOString() })
      this.onEvent(`turno ok conv=${c.id} ms=${Date.now() - started}`)
    } catch (err) {
      const te = err instanceof TurnError ? err : null
      const timeout = te?.timeout ?? false
      const msg = te ? te.message : 'Erro ao falar com o bot. Tente de novo.'
      if (!te) this.onEvent(`turno falhou conv=${c.id}: ${(err as Error).message}`)
      c.messages.push({ id: randomId('m_'), role: 'error', text: timeout ? `${msg} Se a resposta chegar, ela aparece aqui.` : msg, at: new Date().toISOString() })
      if (timeout && c.orcaChatId) c.late = { marker, until: Date.now() + 24 * 3600_000, lastCheck: Date.now() }
    } finally {
      c.pending = null
      c.lastActivityAt = new Date().toISOString()
      this.store.save(c)
    }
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
      throw new TurnError('Não consegui abrir um chat novo com o bot. Tente de novo.')
    })
  }

  private async pollReply(chatId: string, marker: string, deadline: number): Promise<string> {
    for (;;) {
      const r = await this.orca.read(chatId, 100)
      const reply = extractReply(r.entries, r.state, marker)
      if (reply !== null) return reply
      if (Date.now() > deadline) throw new TurnError('O bot demorou demais para responder.', true)
      await sleep(this.pollMs)
    }
  }

  // Tenta achar uma resposta atrasada (no máximo uma leitura a cada 15 s por conversa).
  checkLate(c: Conversation): void {
    const late = c.late
    if (!late || c.pending || !c.orcaChatId) return
    const now = Date.now()
    if (now > late.until) {
      c.late = null
      this.store.save(c)
      return
    }
    if (now - late.lastCheck < 15_000) return
    late.lastCheck = now
    this.orca.read(c.orcaChatId, 100).then(
      (r) => {
        const reply = extractReply(r.entries, r.state, late.marker)
        if (reply === null || c.late !== late) return
        c.messages.push({ id: randomId('m_'), role: 'assistant', text: reply, at: new Date().toISOString() })
        c.late = null
        c.lastActivityAt = new Date().toISOString()
        this.store.save(c)
      },
      () => {}
    )
  }
}
