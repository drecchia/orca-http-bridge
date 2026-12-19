// Orca falso para testes: guarda chats em memória e responde "eco: <última linha>".
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import type { ChatInfo, OrcaClient, ReadEntry, ReadResult, WaitResult } from '../src/core/orca.ts'

type FakeChat = { id: string; title: string; bot: string; entries: ReadEntry[]; busyUntil: number }

export class FakeOrca implements OrcaClient {
  chats: FakeChat[] = []
  sent: string[] = [] // todo corpo enviado ao "bot"
  delayMs = 0
  private n = 0

  private answer(chat: FakeChat, body: string): void {
    chat.entries.push({ kind: 'message', role: 'user', text: body })
    const last = body.trim().split('\n').pop() ?? ''
    chat.busyUntil = Date.now() + this.delayMs
    chat.entries.push({ kind: 'tool', text: 'Read ...' })
    chat.entries.push({ kind: 'message', role: 'assistant', text: `eco: ${last}` })
  }

  async listChats(bot: string): Promise<ChatInfo[]> {
    return this.chats.filter((c) => c.bot === bot).map((c) => ({ id: c.id, title: c.title }))
  }
  async createChat(bot: string, subject: string, body: string): Promise<void> {
    this.sent.push(body)
    const chat: FakeChat = { id: `chat-${++this.n}`, title: `http-bridge: ${subject}`, bot, entries: [], busyUntil: 0 }
    this.chats.push(chat)
    this.answer(chat, body)
  }
  async send(chatId: string, text: string): Promise<string> {
    const chat = this.chats.find((c) => c.id === chatId)
    if (!chat) throw new Error('chat closed')
    this.sent.push(text)
    this.answer(chat, text)
    return `req-${chatId}-${chat.entries.length}`
  }
  async wait(_requestId: string, _timeoutSec: number): Promise<WaitResult> {
    return { status: 'done', outcome: 'success', exitCode: 0 }
  }
  async read(chatId: string, _limit: number): Promise<ReadResult> {
    const chat = this.chats.find((c) => c.id === chatId)
    if (!chat) throw new Error('no chat')
    if (Date.now() < chat.busyUntil) return { state: 'working', entries: chat.entries.slice(0, -1) }
    return { state: 'done', entries: chat.entries }
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

export function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
  const until = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > until) throw new Error('waitFor: tempo esgotado')
    await new Promise((r) => setTimeout(r, 20))
  }
}
