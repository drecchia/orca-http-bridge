// Demo for screenshots: starts ONE bot with a FAKE Orca (canned replies), in a temporary
// folder, with the person "Ana" and three sample conversations. It uses neither Orca nor settings.json.
//
//   node scripts/demo/demo.ts [--port 8799] [--data <folder>]
//
// Prints the access link to the console. Demo/test only: it changes nothing in the product.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { normalizeBot } from '../../src/core/config.ts'
import type { ChatInfo, OrcaClient, ReadEntry, ReadResult, WaitResult } from '../../src/core/orca.ts'
import { BotServer } from '../../src/core/server.ts'
import { linkFor } from '../../src/core/users.ts'
import { argValue } from '../../src/standalone.ts'

const fence = '```'
const REPLIES: { match: RegExp; text: string; delayMs?: number }[] = [
  {
    match: /sales/i,
    text: [
      'Here is the Q3 sales summary by region (in $ thousand):',
      '',
      '| Region | Jul | Aug | Sep | Total |',
      '|---|---:|---:|---:|---:|',
      '| Northeast | 61 | 58 | 72 | **191** |',
      '| South | 42 | 48 | 55 | **145** |',
      '| Midwest | 28 | 35 | 39 | **102** |',
      '| West | 19 | 22 | 26 | **67** |',
      '',
      '**Highlight:** September was the best month in every region (+19% over July).',
      '',
      `${fence}chart`,
      JSON.stringify({
        type: 'bar',
        title: 'Sales by month ($ thousand)',
        labels: ['Northeast', 'South', 'Midwest', 'West'],
        datasets: [
          { label: 'Jul', data: [61, 42, 28, 19] },
          { label: 'Aug', data: [58, 48, 35, 22] },
          { label: 'Sep', data: [72, 55, 39, 26] }
        ]
      }),
      fence,
      '',
      'Do you want me to compare it with the previous quarter?'
    ].join('\n')
  },
  {
    match: /flow/i,
    text: [
      'Sure! Here is the approval flow we agreed on:',
      '',
      `${fence}mermaid`,
      'flowchart LR',
      '  A[Draft] --> B{Ana reviews}',
      '  B -- changes --> A',
      '  B -- ok --> C[Marketing approves]',
      '  C --> D((Published))',
      fence,
      '',
      'Each step has a deadline of **1 business day**. If the review asks for changes, the draft goes back to Ana.'
    ].join('\n')
  },
  {
    match: /meeting/i,
    text: [
      '## Launch meeting summary',
      '',
      '- **Launch date:** March 15',
      '- **Audience:** current customers first, then an open campaign',
      '- **Budget:** unchanged, with 20% for ads',
      '',
      '**Next steps**',
      '1. Ana: draft the posts by Friday',
      '2. Marketing: approve copy and images',
      '3. Sales team: prepare the launch offer'
    ].join('\n')
  },
  {
    match: /photo|attach/i,
    text: 'It does! The shop window with warm light fits idea **2 (Behind the scenes)**. Suggested caption: *"Every detail designed for you. Come see it up close!"*'
  },
  {
    match: /captions/i,
    delayMs: 15 * 60_000, // stays "thinking" to show the queue
    text: 'Done! Captions for the 5 posts...'
  },
  {
    match: /post/i,
    text: [
      'Here are 5 ideas for the store\'s Instagram:',
      '',
      '1. **Before and after** of a product in use',
      '2. **Behind the scenes**: how we set up the shop window',
      '3. **Quick tip** in a 15-second video',
      '4. **Testimonial** from a loyal customer',
      '5. **Poll** in stories: which color should we launch first?',
      '',
      'Do you want me to write the captions?'
    ].join('\n')
  }
]

function replyFor(body: string): { text: string; delayMs: number } {
  const userText = body.slice(body.lastIndexOf('\n\n') + 2)
  const hit = REPLIES.find((r) => r.match.test(userText))
  return { text: hit?.text ?? 'Got it! How else can I help?', delayMs: hit?.delayMs ?? 1200 }
}

type DemoChat = { id: string; title: string; bot: string; entries: ReadEntry[]; readyAt: number; pendingReply: string | null }

// Fake Orca: keeps chats in memory and answers with the canned text after a delay.
class DemoOrca implements OrcaClient {
  private chats: DemoChat[] = []
  private n = 0

  private answer(chat: DemoChat, body: string): void {
    chat.entries.push({ kind: 'message', role: 'user', text: body })
    const r = replyFor(body)
    chat.readyAt = Date.now() + r.delayMs
    chat.pendingReply = r.text
  }
  private settle(chat: DemoChat): boolean {
    if (chat.pendingReply && Date.now() >= chat.readyAt) {
      chat.entries.push({ kind: 'message', role: 'assistant', text: chat.pendingReply })
      chat.pendingReply = null
    }
    return chat.pendingReply === null
  }
  async listChats(bot: string): Promise<ChatInfo[]> {
    return this.chats.filter((c) => c.bot === bot).map((c) => ({ id: c.id, title: c.title }))
  }
  async createChat(bot: string, subject: string, body: string): Promise<void> {
    const chat: DemoChat = { id: `demo-${++this.n}`, title: `http-bridge: ${subject}`, bot, entries: [], readyAt: 0, pendingReply: null }
    this.chats.push(chat)
    this.answer(chat, body)
  }
  async send(chatId: string, text: string): Promise<string> {
    const chat = this.chats.find((c) => c.id === chatId)
    if (!chat) throw new Error('chat closed')
    this.answer(chat, text)
    return `req-${chatId}-${chat.entries.length}`
  }
  async wait(_requestId: string, _timeoutSec: number): Promise<WaitResult> {
    return { status: 'done', outcome: 'success', exitCode: 0 }
  }
  async read(chatId: string, _limit: number): Promise<ReadResult> {
    const chat = this.chats.find((c) => c.id === chatId)
    if (!chat) throw new Error('no chat')
    return { state: this.settle(chat) ? 'done' : 'working', entries: chat.entries }
  }
}

// Sample PNG (a gradient "shop window"), with no dependencies.
function demoPng(w = 480, h = 320): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    for (let x = 0; x < w; x++) {
      const t = y / h
      let rgb = [Math.round(250 - 60 * t), Math.round(190 - 90 * t), Math.round(120 - 40 * t)]
      const inWindow = x > 60 && x < 420 && y > 50 && y < 250
      const shelf = inWindow && (y === 150 || y === 151 || y === 248 || y === 249)
      const box = inWindow && ((x > 100 && x < 170 && y > 90 && y < 150) || (x > 210 && x < 260 && y > 110 && y < 150) || (x > 300 && x < 380 && y > 180 && y < 248))
      if (inWindow) rgb = [Math.round(255 - 30 * t), Math.round(236 - 40 * t), Math.round(200 - 40 * t)]
      if (box) rgb = x < 180 ? [210, 90, 70] : x < 270 ? [70, 130, 180] : [90, 160, 110]
      if (shelf) rgb = [120, 80, 50]
      raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3)
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const port = Number(argValue(args, '--port') ?? 8799)
  const dataDir = argValue(args, '--data') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hb-demo-'))
  const cfg = normalizeBot({ id: 'demo', name: 'Assistant', displayName: 'Assistant', port, welcome: "Hello! I'm the store assistant. How can I help?", audio: { enabled: true } })
  const server = new BotServer(cfg, { orca: new DemoOrca(), dataDir, getAudioKey: () => 'demo', pollMs: 300 })
  await server.start()

  const { user, token } = server.users.add('Ana')
  const base = `http://127.0.0.1:${port}`
  const api = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
    const isBuf = Buffer.isBuffer(body)
    const r = await fetch(base + p, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body && !isBuf ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : isBuf ? (body as Buffer as BodyInit) : JSON.stringify(body)
    })
    if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${await r.text()}`)
    return r.json()
  }
  const idle = async (id: string) => {
    for (;;) {
      const c = await api('GET', `/api/conversations/${id}`)
      if (!c.pending) return
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  const talk = async (title: string, texts: (string | { text: string; image: string })[]) => {
    const { conversation } = await api('POST', '/api/conversations', { text: '' })
    for (const t of texts) {
      const attachmentIds: string[] = []
      let text = t as string
      if (typeof t !== 'string') {
        const up = await api('POST', `/api/conversations/${conversation.id}/attachments`, demoPng(), { 'X-Filename': t.image, 'Content-Type': 'image/png' })
        attachmentIds.push(up.attachment.id)
        text = t.text
      }
      await api('POST', `/api/conversations/${conversation.id}/messages`, { text, attachmentIds })
      await idle(conversation.id)
    }
    const c = server.store.getOwned(conversation.id, user.id)
    if (c) {
      c.title = title
      server.store.save(c)
    }
  }

  await talk('Meeting summary', ["Summarize yesterday's meeting about the launch", 'Draw the approval flow we agreed on'])
  await talk('Post ideas', ["Give me 5 post ideas for the store's Instagram", { text: 'Does this photo work for any of them?', image: 'shop-window.png' }])
  await talk('Quarterly sales', ['Show the quarterly sales by region, with a table and a chart'])

  console.log(`Demo ready (data in ${dataDir}).`)
  console.log(`Open: ${linkFor(base, token)}`)
  process.on('SIGINT', () => void server.stop().then(() => process.exit(0)))
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
