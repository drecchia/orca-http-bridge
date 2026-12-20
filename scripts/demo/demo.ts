// Demonstração para capturas de tela: sobe UM bot com um Orca FALSO (respostas prontas), numa pasta
// temporária, com a pessoa "Ana" e três conversas de exemplo. Não usa o Orca nem o settings.json.
//
//   node scripts/demo/demo.ts [--port 8799] [--data <pasta>]
//
// Mostra o link de acesso no console. Só para demo/teste: não muda nada no produto.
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
    match: /vendas/i,
    text: [
      'Aqui está o resumo das vendas do 3º trimestre por região (em R$ mil):',
      '',
      '| Região | Jul | Ago | Set | Total |',
      '|---|---:|---:|---:|---:|',
      '| Sudeste | 61 | 58 | 72 | **191** |',
      '| Sul | 42 | 48 | 55 | **145** |',
      '| Nordeste | 28 | 35 | 39 | **102** |',
      '| Centro-Oeste | 19 | 22 | 26 | **67** |',
      '',
      '**Destaque:** setembro foi o melhor mês em todas as regiões (+19% sobre julho).',
      '',
      `${fence}chart`,
      JSON.stringify({
        type: 'bar',
        title: 'Vendas por mês (R$ mil)',
        labels: ['Sudeste', 'Sul', 'Nordeste', 'Centro-Oeste'],
        datasets: [
          { label: 'Jul', data: [61, 42, 28, 19] },
          { label: 'Ago', data: [58, 48, 35, 22] },
          { label: 'Set', data: [72, 55, 39, 26] }
        ]
      }),
      fence,
      '',
      'Quer que eu compare com o trimestre anterior?'
    ].join('\n')
  },
  {
    match: /fluxo/i,
    text: [
      'Claro! Este é o fluxo de aprovação que combinamos:',
      '',
      `${fence}mermaid`,
      'flowchart LR',
      '  A[Rascunho] --> B{Revisão da Ana}',
      '  B -- ajustes --> A',
      '  B -- ok --> C[Marketing aprova]',
      '  C --> D((Publicado))',
      fence,
      '',
      'O prazo de cada etapa é de **1 dia útil**. Se a revisão pedir ajustes, o rascunho volta para a Ana.'
    ].join('\n')
  },
  {
    match: /reunião/i,
    text: [
      '## Resumo da reunião de lançamento',
      '',
      '- **Data de lançamento:** 15 de março',
      '- **Público:** clientes atuais primeiro, depois campanha aberta',
      '- **Orçamento:** mantido, com 20% para anúncios',
      '',
      '**Próximos passos**',
      '1. Ana: rascunho dos posts até sexta',
      '2. Marketing: aprovar textos e imagens',
      '3. Time de vendas: preparar a oferta de lançamento'
    ].join('\n')
  },
  {
    match: /foto|anexo/i,
    text: 'Serve sim! A vitrine com luz quente combina com a ideia **2 (Bastidores da loja)**. Sugestão de legenda: *"Cada detalhe pensado para você. Venha ver de perto!"*'
  },
  {
    match: /legendas/i,
    delayMs: 15 * 60_000, // fica "pensando" para mostrar a fila
    text: 'Pronto! Legendas dos 5 posts...'
  },
  {
    match: /post/i,
    text: [
      'Aqui vão 5 ideias para o Instagram da loja:',
      '',
      '1. **Antes e depois** de um produto em uso',
      '2. **Bastidores da loja**: como montamos a vitrine',
      '3. **Dica rápida** em vídeo de 15 segundos',
      '4. **Depoimento** de um cliente fiel',
      '5. **Enquete** nos stories: qual cor lançar primeiro?',
      '',
      'Quer que eu escreva as legendas?'
    ].join('\n')
  }
]

function replyFor(body: string): { text: string; delayMs: number } {
  const userText = body.slice(body.lastIndexOf('\n\n') + 2)
  const hit = REPLIES.find((r) => r.match.test(userText))
  return { text: hit?.text ?? 'Entendi! Como posso ajudar mais?', delayMs: hit?.delayMs ?? 1200 }
}

type DemoChat = { id: string; title: string; bot: string; entries: ReadEntry[]; readyAt: number; pendingReply: string | null }

// Orca falso: guarda os chats em memória e responde com o texto pronto depois de um atraso.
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

// PNG de exemplo (uma "vitrine" em gradiente), sem dependências.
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
  const cfg = normalizeBot({ id: 'demo', name: 'Assistente', displayName: 'Assistente', port, welcome: 'Olá! Sou o assistente da loja. Como posso ajudar?', audio: { enabled: true } })
  const server = new BotServer(cfg, { orca: new DemoOrca(), dataDir, getAudioKey: () => 'demo', pollMs: 300 })
  await server.start()

  const { user, token } = server.users.add('Ana')
  const base = `http://127.0.0.1:${port}`
  const api = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
    const isBuf = Buffer.isBuffer(body)
    const r = await fetch(base + p, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body && !isBuf ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : isBuf ? (body as Buffer) : JSON.stringify(body)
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

  await talk('Resumo da reunião', ['Resuma a reunião de ontem sobre o lançamento', 'Desenhe o fluxo de aprovação que combinamos'])
  await talk('Ideias de post', ['Me dê 5 ideias de post para o Instagram da loja', { text: 'Essa foto serve para algum deles?', image: 'vitrine.png' }])
  await talk('Vendas do trimestre', ['Mostre as vendas do trimestre por região, com tabela e gráfico'])

  console.log(`Demo pronta (dados em ${dataDir}).`)
  console.log(`Abra: ${linkFor(base, token)}`)
  process.on('SIGINT', () => void server.stop().then(() => process.exit(0)))
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
