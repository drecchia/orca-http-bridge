// Worker do plugin (trusted-worker), no mesmo padrão do orca-telegram-bridge: o dono abre um bot
// no Orca, abre o painel "HTTP" e liga o bridge só para esse bot, com a config dele.
// Cada bot ligado = um servidor HTTP próprio (src/core/server.ts), na sua porta e na sua pasta
// ~/.orca-http-bridge/<id do bot>/. Pessoas, links, conversas, anexos e logs ficam separados por bot.
// Fala com o Orca só pela CLI oficial e pela API de plugin; não lê arquivos internos do Orca.
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { normalizeBot } from './core/config.ts'
import type { BotConfig } from './core/config.ts'
import { OrcaCli, resolveOrcaBinary } from './core/orca.ts'
import type { OrcaClient } from './core/orca.ts'
import { BotServer, paths } from './core/server.ts'
import { linkFor, UserStore } from './core/users.ts'
import type { BotView, FocusedBot, OrcaBot, PanelBotConfig } from './protocol.ts'

const STORAGE_BOTS = 'bots'
const STATUS_BAR_ID = 'http-status'
// Porta ainda presa (ex.: o worker anterior ainda fechando depois de um reinício): tenta de novo.
const DEFAULT_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000]
const audioSecretKey = (botId: string) => `audioKey.${botId}`

type StoredBot = { name: string; enabled: boolean; config: PanelBotConfig }

export type WorkerDeps = {
  orca: () => OrcaClient
  listBots: () => Promise<OrcaBot[]>
  dataRoot: string
  retryDelaysMs?: number[] // esperas entre tentativas quando a porta está em uso (EADDRINUSE)
}

type Runtime = {
  server: BotServer | null
  status: 'stopped' | 'running' | 'error'
  error: string | null
  key: string // config com que subiu: mesma config + já ativo = start não faz nada
  retry: NodeJS.Timeout | null
}

function errText(err: unknown): string {
  const e = err as NodeJS.ErrnoException
  if (e?.code === 'EADDRINUSE') return 'Porta em uso por outro programa (ou outro bot).'
  if (e?.code === 'EACCES') return 'Sem permissão para usar esta porta.'
  return e instanceof Error ? e.message : String(err)
}

function toPanelConfig(cfg: BotConfig): PanelBotConfig {
  const { id: _id, name: _name, ...rest } = cfg
  return rest
}

export class HttpBridgeManager {
  private orca: OrcaWorkerApi
  private deps: WorkerDeps
  private stored: Record<string, StoredBot> = {}
  private runtimes = new Map<string, Runtime>()
  private client: OrcaClient | null = null
  private botsCache: { at: number; bots: OrcaBot[] } | null = null
  private ops = new Map<string, Promise<void>>()
  private statusBarFailed = false

  constructor(orca: OrcaWorkerApi, deps: WorkerDeps) {
    this.orca = orca
    this.deps = deps
  }

  async init(): Promise<void> {
    const saved = await this.orca.storage.get(STORAGE_BOTS)
    this.stored = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as unknown as Record<string, StoredBot>) : {}
    for (const [botId, s] of Object.entries(this.stored)) {
      if (s.enabled) await this.start(botId)
    }
    this.syncStatusBar()
  }

  async dispose(): Promise<void> {
    for (const botId of [...this.runtimes.keys()]) await this.stop(botId)
  }

  private orcaClient(): OrcaClient {
    if (!this.client) this.client = this.deps.orca()
    return this.client
  }

  private dataDir(botId: string): string {
    return path.join(this.deps.dataRoot, botId)
  }

  private config(botId: string, name: string): BotConfig {
    const s = this.stored[botId]
    return normalizeBot({ ...(s?.config ?? {}), id: botId, name: s?.name || name })
  }

  private async save(): Promise<void> {
    await this.orca.storage.set(STORAGE_BOTS, JSON.parse(JSON.stringify(this.stored)))
  }

  private changed(botId: string): void {
    this.orca.panels.post('http.changed', { botId })
  }

  // Um start/stop por vez para cada bot: dois starts juntos não brigam pela mesma porta.
  private serial(botId: string, fn: () => Promise<void>): Promise<void> {
    const next = (this.ops.get(botId) ?? Promise.resolve()).then(fn, fn)
    const tail = next.catch(() => {})
    this.ops.set(botId, tail)
    void tail.then(() => {
      if (this.ops.get(botId) === tail) this.ops.delete(botId)
    })
    return next
  }

  private start(botId: string): Promise<void> {
    return this.serial(botId, () => this.startNow(botId, 0))
  }

  private stop(botId: string): Promise<void> {
    return this.serial(botId, () => this.stopNow(botId))
  }

  // Idempotente: já ativo com a mesma config = não faz nada. Porta em uso = tenta de novo com espera crescente.
  private async startNow(botId: string, attempt: number): Promise<void> {
    const s = this.stored[botId]
    if (!s) return
    let cfg: BotConfig
    try {
      cfg = this.config(botId, s.name)
    } catch (err) {
      await this.stopNow(botId)
      this.runtimes.set(botId, { server: null, status: 'error', error: errText(err), key: '', retry: null })
      this.orca.log(`[${s.name}] não iniciou: ${errText(err)}`)
      this.syncStatusBar()
      return
    }
    const key = JSON.stringify(cfg)
    const cur = this.runtimes.get(botId)
    if (cur?.status === 'running' && cur.key === key) return
    await this.stopNow(botId)
    const rt: Runtime = { server: null, status: 'stopped', error: null, key, retry: null }
    this.runtimes.set(botId, rt)
    try {
      const server = new BotServer(cfg, {
        orca: this.orcaClient(),
        dataDir: this.dataDir(botId),
        getAudioKey: async () => (await this.orca.secrets.get(audioSecretKey(botId)))?.trim() || null,
        onEvent: (msg) => this.orca.log(`[${cfg.name}] ${msg}`)
      })
      await server.start()
      rt.server = server
      rt.status = 'running'
      this.orca.log(`[${cfg.name}] HTTP ativo em http://${cfg.host}:${cfg.port}${attempt ? ` (tentativa ${attempt + 1})` : ''}`)
    } catch (err) {
      rt.status = 'error'
      rt.error = errText(err)
      const code = (err as NodeJS.ErrnoException)?.code
      const delays = this.deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
      const delay = code === 'EADDRINUSE' ? delays[attempt] : undefined
      if (delay !== undefined) {
        rt.error += ` Tentando de novo em ${delay / 1000} s (${attempt + 1}/${delays.length}).`
        rt.retry = setTimeout(() => {
          rt.retry = null
          void this.serial(botId, async () => {
            // Desligado, reconfigurado ou parado nesse meio tempo: esta tentativa não vale mais.
            if (this.runtimes.get(botId) !== rt || !this.stored[botId]?.enabled) return
            await this.startNow(botId, attempt + 1)
            this.changed(botId)
          })
        }, delay)
        rt.retry.unref?.()
      }
      this.orca.log(`[${cfg.name}] não iniciou em http://${cfg.host}:${cfg.port} (${code ?? 'erro'}): ${rt.error}`)
    }
    this.syncStatusBar()
  }

  private async stopNow(botId: string): Promise<void> {
    const rt = this.runtimes.get(botId)
    if (!rt) return
    if (rt.retry) clearTimeout(rt.retry)
    rt.retry = null
    this.runtimes.delete(botId)
    if (rt.server) await rt.server.stop()
    this.syncStatusBar()
  }

  // O item na barra de status também mantém o worker sempre ligado: o Orca não desliga por ociosidade
  // um worker com statusBarItems (sem isso, o servidor HTTP morria ~5 min depois do último uso do painel).
  private syncStatusBar(): void {
    const all = [...this.runtimes.entries()]
    const running = all.filter(([, r]) => r.status === 'running').length
    const failed = all.filter(([, r]) => r.status === 'error').length
    const names = all.map(([id, r]) => `${this.stored[id]?.name ?? id}: ${r.status === 'running' ? 'ativo' : r.status === 'error' ? 'erro' : 'parado'}`)
    const params = {
      id: STATUS_BAR_ID,
      text: failed ? `HTTP: ${failed} com erro` : `HTTP: ${running} ativo${running === 1 ? '' : 's'}`,
      tone: (failed ? 'danger' : running ? 'success' : 'neutral') as 'danger' | 'success' | 'neutral',
      tooltip: names.length ? `HTTP Bridge\n${names.join('\n')}` : 'HTTP Bridge: nenhum bot ligado'
    }
    this.orca.host.call('statusBar.update', params).then(
      () => {
        this.statusBarFailed = false
      },
      (err) => {
        if (!this.statusBarFailed) this.orca.log(`barra de status: ${errText(err)}`)
        this.statusBarFailed = true
      }
    )
  }

  async view(botId: string, name: string): Promise<BotView> {
    checkId(botId)
    const s = this.stored[botId]
    const cfg = this.config(botId, name)
    const rt = this.runtimes.get(botId)
    const users = new UserStore(paths(this.dataDir(botId)).users)
    return {
      botId,
      name: s?.name || name,
      configured: !!s,
      enabled: !!s?.enabled,
      status: rt?.status ?? 'stopped',
      error: rt?.error ?? null,
      localUrl: `http://${cfg.host}:${cfg.port}`,
      config: toPanelConfig(cfg),
      people: users.list().map(({ tokenHash: _h, ...p }) => p),
      audioKeySet: !!(await this.orca.secrets.get(audioSecretKey(botId)))?.trim(),
      dataDir: this.dataDir(botId)
    }
  }

  async saveConfig(botId: string, name: string, config: PanelBotConfig): Promise<BotView> {
    checkId(botId)
    let cfg: BotConfig
    try {
      cfg = normalizeBot({ ...config, id: botId, name })
    } catch (err) {
      throw Object.assign(new Error(errText(err)), { code: 'invalid_params' })
    }
    // Cada bot na sua porta.
    for (const [otherId, other] of Object.entries(this.stored)) {
      if (otherId !== botId && Number(other.config?.port) === cfg.port) {
        throw Object.assign(new Error(`A porta ${cfg.port} já é do bot ${other.name}.`), { code: 'conflict' })
      }
    }
    const prev = this.stored[botId]
    this.stored[botId] = { name, enabled: prev?.enabled ?? false, config: toPanelConfig(cfg) }
    await this.save()
    if (this.stored[botId].enabled) await this.start(botId)
    this.changed(botId)
    return this.view(botId, name)
  }

  async setEnabled(botId: string, name: string, enabled: boolean): Promise<BotView> {
    checkId(botId)
    if (!this.stored[botId]) this.stored[botId] = { name, enabled: false, config: toPanelConfig(this.config(botId, name)) }
    this.stored[botId].enabled = enabled
    this.stored[botId].name = name
    await this.save()
    if (enabled) await this.start(botId)
    else await this.stop(botId)
    this.changed(botId)
    return this.view(botId, name)
  }

  async addPerson(botId: string, name: string, personName: string): Promise<{ view: BotView; link: string }> {
    checkId(botId)
    const users = new UserStore(paths(this.dataDir(botId)).users)
    let token: string
    try {
      token = users.add(personName).token
    } catch (err) {
      throw Object.assign(new Error(errText(err)), { code: 'invalid_params' })
    }
    this.changed(botId)
    return { view: await this.view(botId, name), link: linkFor(this.config(botId, name).publicUrl, token) }
  }

  async revokePerson(botId: string, name: string, userId: string): Promise<BotView> {
    checkId(botId)
    new UserStore(paths(this.dataDir(botId)).users).revoke(String(userId))
    this.changed(botId)
    return this.view(botId, name)
  }

  async setAudioKey(botId: string, name: string, key: string): Promise<BotView> {
    checkId(botId)
    const clean = String(key ?? '').trim()
    if (clean) await this.orca.secrets.set(audioSecretKey(botId), clean)
    else await this.orca.secrets.delete(audioSecretKey(botId))
    this.changed(botId)
    return this.view(botId, name)
  }

  async bots(): Promise<{ bots: OrcaBot[]; error: string | null }> {
    if (this.botsCache && Date.now() - this.botsCache.at < 30_000) return { bots: this.botsCache.bots, error: null }
    try {
      const bots = await this.deps.listBots()
      this.botsCache = { at: Date.now(), bots }
      return { bots, error: null }
    } catch (err) {
      return { bots: this.botsCache?.bots ?? [], error: `Não consegui listar os bots do Orca: ${errText(err)}` }
    }
  }

  // O bot aberto na barra lateral: o Orca foca a "home" do bot. Comparamos o nome do workspace
  // focado com os nomes de `orca bot list` (sem ler arquivos internos do Orca). Se não bater,
  // o painel deixa o dono escolher o bot numa lista.
  async focusedBot(): Promise<FocusedBot> {
    let ctx: { displayName?: string } | null
    try {
      ctx = await this.orca.host.call('workspace.readContext')
    } catch (err) {
      return { kind: 'unknown', reason: errText(err) }
    }
    if (!ctx?.displayName) return { kind: 'none' }
    const { bots } = await this.bots()
    const wanted = ctx.displayName.trim().toLowerCase()
    const hit = bots.find((b) => b.name.trim().toLowerCase() === wanted)
    return hit ? { kind: 'bot', bot: hit } : { kind: 'none' }
  }
}

function checkId(botId: string): void {
  if (typeof botId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(botId)) {
    throw Object.assign(new Error('botId inválido.'), { code: 'invalid_params' })
  }
}

let active: HttpBridgeManager | null = null

export async function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDeps): Promise<HttpBridgeManager> {
  const m = new HttpBridgeManager(orca, deps)
  active = m
  orca.panels.handle('http.bots', () => m.bots())
  orca.panels.handle('http.focusedBot', () => m.focusedBot())
  orca.panels.handle('http.getBot', ({ botId, name }) => m.view(botId, name))
  orca.panels.handle('http.saveConfig', ({ botId, name, config }) => m.saveConfig(botId, name, config))
  orca.panels.handle('http.setEnabled', ({ botId, name, enabled }) => m.setEnabled(botId, name, Boolean(enabled)))
  orca.panels.handle('http.addPerson', ({ botId, name, personName }) => m.addPerson(botId, name, personName))
  orca.panels.handle('http.revokePerson', ({ botId, name, userId }) => m.revokePerson(botId, name, userId))
  orca.panels.handle('http.setAudioKey', ({ botId, name, key }) => m.setAudioKey(botId, name, key))
  await m.init()
  return m
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let cli: OrcaCli | null = null
  const getCli = () => (cli ??= new OrcaCli(resolveOrcaBinary(process.env.ORCA_HTTP_BRIDGE_CLI ?? '')))
  await activateWithDeps(orca, {
    orca: getCli,
    listBots: () => getCli().listBots(),
    dataRoot: path.join(os.homedir(), '.orca-http-bridge')
  })
}

export async function deactivate(): Promise<void> {
  if (active) {
    await active.dispose()
    active = null
  }
}

