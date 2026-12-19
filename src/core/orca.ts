// Fala com o Orca só pela CLI oficial `orca`. Nunca lê nem grava arquivos internos do Orca.
//
// Segurança: o texto do usuário nunca passa por um shell. spawn com lista de argumentos e
// shell:false, e só para um executável real (orca.exe ou node). Um shim .cmd/.bat/.ps1 é recusado,
// porque o Node só roda .cmd com shell (e shell = injeção de comando pelo texto do usuário).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type ProcessResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean }

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

// No Windows o orca.exe é um lançador com processo filho: child.kill() deixaria o filho órfão.
function killTree(pid: number | undefined, fallback: () => void): void {
  if (process.platform === 'win32' && pid !== undefined) {
    const k = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', shell: false })
    k.on('error', fallback)
    return
  }
  fallback()
}

const UNSAFE_WIN_EXT = /\.(cmd|bat|ps1|vbs|js)$/i

export function runProcess(
  command: string,
  args: string[],
  opts: { stdin?: string; timeoutMs: number; env?: NodeJS.ProcessEnv }
): Promise<ProcessResult> {
  if (process.platform === 'win32' && UNSAFE_WIN_EXT.test(command)) {
    return Promise.reject(new Error(`Recusado: ${command} não é um executável real (shim de shell).`))
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: false,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outSize = 0
    let timedOut = false
    let done = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid, () => child.kill('SIGKILL'))
    }, opts.timeoutMs)
    child.stdout.on('data', (c: Buffer) => {
      outSize += c.length
      if (outSize <= MAX_OUTPUT_BYTES) out.push(c)
    })
    child.stderr.on('data', (c: Buffer) => { if (err.length < 64) err.push(c) })
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(opts.stdin ?? '')
  })
}

function searchPath(names: string[]): string | null {
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name)
      if (fs.existsSync(full)) return full
    }
  }
  return null
}

export function resolveOrcaBinary(configured = ''): string {
  if (configured) {
    if (process.platform === 'win32' && UNSAFE_WIN_EXT.test(configured)) {
      throw new Error(`orca.cli aponta para um shim (${configured}). Use o orca.exe real.`)
    }
    if (!fs.existsSync(configured)) throw new Error(`orca.cli não encontrado: ${configured}`)
    return configured
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    const candidate = path.join(local, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (fs.existsSync(candidate)) return candidate
    // Ao lado do orca.cmd no PATH fica o orca.exe real.
    const exe = searchPath(['orca.exe'])
    if (exe) return exe
    throw new Error('orca.exe não encontrado. Configure "orca.cli" em settings.json com o caminho do orca.exe.')
  }
  const bin = searchPath(['orca', 'orca-ide'])
  if (bin) return bin
  throw new Error('CLI do Orca não encontrada no PATH. Configure "orca.cli" em settings.json.')
}

// Variáveis de identidade herdadas de um terminal do Orca fazem `orchestration send` falhar
// (consumer_fenced). Mesma lista do orca-telegram-bridge.
export function cleanOrcaEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of [
    'ORCA_SESSION_ID', 'ORCA_RUN_ID', 'ORCA_WORKTREE_ID', 'ORCA_DISPATCH_ID', 'ORCA_TASK_ID', 'ORCA_TERMINAL_HANDLE',
    'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_AGENT_SESSION_TOOL_TOKEN', 'ORCA_BOT_TOOLS_TOKEN',
    'ORCA_MCP_TOKEN', 'ORCA_PANE_KEY', 'ORCA_STRUCTURED_SESSION'
  ]) delete env[k]
  return env
}

export type ChatInfo = { id: string; title: string; lastActivityAt?: number; closed?: boolean }
export type ReadEntry = { kind: string; role?: string; text?: string }
export type ReadResult = { state: string | null; entries: ReadEntry[] }
export type WaitResult = { status: string; outcome?: string; exitCode: number | null }

// O que o bridge precisa do Orca. Os testes trocam por um falso.
export interface OrcaClient {
  listChats(bot: string): Promise<ChatInfo[]>
  createChat(bot: string, subject: string, body: string): Promise<void>
  send(chatId: string, text: string): Promise<string>
  wait(requestId: string, timeoutSec: number): Promise<WaitResult>
  read(chatId: string, limit: number): Promise<ReadResult>
}

export class OrcaCliError extends Error {
  detail: string
  constructor(message: string, detail: string) {
    super(message)
    this.detail = detail
  }
}

export class OrcaCli implements OrcaClient {
  private bin: string
  private env: NodeJS.ProcessEnv
  constructor(bin: string) {
    this.bin = bin
    this.env = cleanOrcaEnv()
  }

  private async run(args: string[], timeoutMs: number, stdin?: string): Promise<{ json: any; code: number | null }> {
    const r = await runProcess(this.bin, args, { stdin, timeoutMs, env: this.env })
    // Só o subcomando e o código vão para a mensagem de erro: nunca o texto do usuário.
    const what = `orca ${args.slice(0, 2).join(' ')}`
    if (r.timedOut) throw new OrcaCliError(`${what}: tempo esgotado`, '')
    let json: any = null
    try {
      json = JSON.parse(r.stdout)
    } catch {
      throw new OrcaCliError(`${what}: saída não é JSON (código ${r.code})`, r.stderr.slice(0, 500))
    }
    return { json, code: r.code }
  }

  private static check(what: string, json: any): any {
    if (!json || json.ok !== true) {
      const msg = json?.error?.message ?? json?.error ?? 'falhou'
      throw new OrcaCliError(`${what}: ${typeof msg === 'string' ? msg.slice(0, 300) : 'falhou'}`, '')
    }
    return json.result
  }

  async listBots(): Promise<{ id: string; name: string }[]> {
    const { json } = await this.run(['bot', 'list', '--json'], 30_000)
    const result = OrcaCli.check('orca bot list', json)
    const bots: unknown[] = Array.isArray(result?.bots) ? result.bots : []
    return bots
      .filter((b: any) => typeof b?.id === 'string' && typeof b?.name === 'string')
      .map((b: any) => ({ id: b.id, name: b.name }))
  }

  async listChats(bot: string): Promise<ChatInfo[]> {
    const { json } = await this.run(['bot', 'chats', '--bot', bot, '--all', '--json'], 60_000)
    const result = OrcaCli.check('orca bot chats', json)
    return Array.isArray(result?.chats) ? result.chats : []
  }

  async createChat(bot: string, subject: string, body: string): Promise<void> {
    const { json } = await this.run(
      ['orchestration', 'send', '--from', 'http-bridge', '--to', `bot:${bot}`, '--chat', 'new', '--type', 'handoff', '--subject', subject, '--body-file', '-', '--json'],
      60_000,
      body
    )
    OrcaCli.check('orca orchestration send', json)
  }

  async send(chatId: string, text: string): Promise<string> {
    const { json } = await this.run(['agent', 'send', `orca_session_id:${chatId}`, text, '--json'], 60_000)
    const result = OrcaCli.check('orca agent send', json)
    const id = result?.receipt?.requestId ?? result?.requestId
    if (typeof id !== 'string') throw new OrcaCliError('orca agent send: sem requestId', '')
    return id
  }

  async wait(requestId: string, timeoutSec: number): Promise<WaitResult> {
    const t = Math.min(Math.max(Math.round(timeoutSec), 1), 600)
    const { json, code } = await this.run(['agent', 'wait', requestId, '--timeout', String(t), '--json'], (t + 30) * 1000)
    const result = json?.result ?? {}
    return { status: String(result.status ?? (code === 2 ? 'timed_out' : 'unknown')), outcome: result.outcome, exitCode: code }
  }

  async read(chatId: string, limit: number): Promise<ReadResult> {
    const { json } = await this.run(['agent', 'read', `orca_session_id:${chatId}`, '--limit', String(Math.min(limit, 100)), '--json'], 60_000)
    const result = OrcaCli.check('orca agent read', json)
    return { state: typeof result?.state === 'string' ? result.state : null, entries: Array.isArray(result?.entries) ? result.entries : [] }
  }
}
