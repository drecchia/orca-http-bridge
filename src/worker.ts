// Plugin worker (trusted-worker), following the same pattern as orca-telegram-bridge: the owner opens a bot
// in Orca, opens the "HTTP" panel and turns the bridge on just for that bot, with its own settings.
// Each enabled bot = its own HTTP server (src/core/server.ts), on its own port and in its own folder
// ~/.orca-http-bridge/<bot id>/. People, links, conversations, attachments and logs are kept separate per bot.
// Talks to Orca only through the official CLI and the plugin API; never reads Orca's internal files.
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
// Port still held (e.g. the previous worker is still shutting down after a restart): try again.
const DEFAULT_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000]
const audioSecretKey = (botId: string) => `audioKey.${botId}`

type StoredBot = { name: string; enabled: boolean; config: PanelBotConfig }

export type WorkerDeps = {
  orca: () => OrcaClient
  listBots: () => Promise<OrcaBot[]>
  dataRoot: string
  retryDelaysMs?: number[] // delays between attempts while the port is in use (EADDRINUSE)
}

type Runtime = {
  server: BotServer | null
  status: 'stopped' | 'running' | 'error'
  error: string | null
  key: string // config it started with: same config + already running = start does nothing
  retry: NodeJS.Timeout | null
}

function errText(err: unknown): string {
  const e = err as NodeJS.ErrnoException
  if (e?.code === 'EADDRINUSE') return 'Port in use by another program (or another bot).'
  if (e?.code === 'EACCES') return 'No permission to use this port.'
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

  // One start/stop at a time per bot: two concurrent starts never fight over the same port.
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

  // Idempotent: already running with the same config = does nothing. Port in use = retry with growing delays.
  private async startNow(botId: string, attempt: number): Promise<void> {
    const s = this.stored[botId]
    if (!s) return
    let cfg: BotConfig
    try {
      cfg = this.config(botId, s.name)
    } catch (err) {
      await this.stopNow(botId)
      this.runtimes.set(botId, { server: null, status: 'error', error: errText(err), key: '', retry: null })
      this.orca.log(`[${s.name}] failed to start: ${errText(err)}`)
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
      this.orca.log(`[${cfg.name}] HTTP active at http://${cfg.host}:${cfg.port}${attempt ? ` (attempt ${attempt + 1})` : ''}`)
    } catch (err) {
      rt.status = 'error'
      rt.error = errText(err)
      const code = (err as NodeJS.ErrnoException)?.code
      const delays = this.deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
      const delay = code === 'EADDRINUSE' ? delays[attempt] : undefined
      if (delay !== undefined) {
        rt.error += ` Retrying in ${delay / 1000} s (${attempt + 1}/${delays.length}).`
        rt.retry = setTimeout(() => {
          rt.retry = null
          void this.serial(botId, async () => {
            // Disabled, reconfigured or stopped in the meantime: this attempt no longer applies.
            if (this.runtimes.get(botId) !== rt || !this.stored[botId]?.enabled) return
            await this.startNow(botId, attempt + 1)
            this.changed(botId)
          })
        }, delay)
        rt.retry.unref?.()
      }
      this.orca.log(`[${cfg.name}] failed to start at http://${cfg.host}:${cfg.port} (${code ?? 'error'}): ${rt.error}`)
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

  // The status bar item also keeps the worker alive: Orca does not shut down an idle worker
  // that has statusBarItems (without it, the HTTP server died ~5 min after the panel was last used).
  private syncStatusBar(): void {
    const all = [...this.runtimes.entries()]
    const running = all.filter(([, r]) => r.status === 'running').length
    const failed = all.filter(([, r]) => r.status === 'error').length
    const names = all.map(([id, r]) => `${this.stored[id]?.name ?? id}: ${r.status === 'running' ? 'active' : r.status === 'error' ? 'error' : 'stopped'}`)
    const params = {
      id: STATUS_BAR_ID,
      text: failed ? `HTTP: ${failed} failed` : `HTTP: ${running} active`,
      tone: (failed ? 'danger' : running ? 'success' : 'neutral') as 'danger' | 'success' | 'neutral',
      tooltip: names.length ? `HTTP Bridge\n${names.join('\n')}` : 'HTTP Bridge: no bot enabled'
    }
    this.orca.host.call('statusBar.update', params).then(
      () => {
        this.statusBarFailed = false
      },
      (err) => {
        if (!this.statusBarFailed) this.orca.log(`status bar: ${errText(err)}`)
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
    // Each bot on its own port.
    for (const [otherId, other] of Object.entries(this.stored)) {
      if (otherId !== botId && Number(other.config?.port) === cfg.port) {
        throw Object.assign(new Error(`Port ${cfg.port} is already used by bot ${other.name}.`), { code: 'conflict' })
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
      return { bots: this.botsCache?.bots ?? [], error: `Could not list the Orca bots: ${errText(err)}` }
    }
  }

  // The bot open in the sidebar: Orca focuses the bot's "home". We compare the focused workspace's
  // name with the names from `orca bot list` (without reading Orca's internal files). If nothing matches,
  // the panel lets the owner pick the bot from a list.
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
    throw Object.assign(new Error('Invalid botId.'), { code: 'invalid_params' })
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

