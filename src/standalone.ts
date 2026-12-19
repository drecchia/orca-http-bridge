// Modo avulso (sem o plugin): `node src/standalone.ts [--config settings.json] [--bot <id>]`.
// Um processo, um servidor HTTP por bot (cada um na sua porta e com a sua pasta em data/<id>/).
import fs from 'node:fs'
import path from 'node:path'
import { normalizeBot } from './core/config.ts'
import type { BotConfig } from './core/config.ts'
import { OrcaCli, resolveOrcaBinary } from './core/orca.ts'
import type { OrcaClient } from './core/orca.ts'
import { BotServer } from './core/server.ts'

export type StandaloneBot = { cfg: BotConfig; dataDir: string; apiKeyEnv: string }
export type StandaloneSettings = { orcaCli: string; bots: StandaloneBot[] }

export function loadStandaloneSettings(file: string): StandaloneSettings {
  if (!fs.existsSync(file)) throw new Error(`${file} não existe. Copie settings.example.json para settings.json.`)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const base = path.dirname(path.resolve(file))
  const dataDir = path.resolve(base, String(raw.dataDir ?? 'data'))
  const defaultKeyEnv = String(raw.audio?.apiKeyEnv ?? 'OPENROUTER_API_KEY')
  if (!Array.isArray(raw.bots) || raw.bots.length === 0) throw new Error('settings.json: "bots" precisa ter ao menos um bot.')
  const ids = new Set<string>()
  const ports = new Set<number>()
  const bots = raw.bots.map((entry: any, i: number) => {
    let cfg: BotConfig
    try {
      cfg = normalizeBot(entry, raw.defaults ?? {})
    } catch (err) {
      throw new Error(`settings.json bots[${i}]: ${(err as Error).message}`)
    }
    if (ids.has(cfg.id)) throw new Error(`settings.json: id repetido ${cfg.id}`)
    if (ports.has(cfg.port)) throw new Error(`settings.json: porta repetida ${cfg.port}`)
    ids.add(cfg.id)
    ports.add(cfg.port)
    return { cfg, dataDir: path.join(dataDir, cfg.id), apiKeyEnv: String(entry?.audio?.apiKeyEnv ?? defaultKeyEnv) }
  })
  return { orcaCli: raw.orca?.cli ? path.resolve(base, raw.orca.cli) : '', bots }
}

export function pickBot(settings: StandaloneSettings, id: string | undefined): StandaloneBot {
  const list = settings.bots
  if (!id && list.length === 1) return list[0]
  const hit = list.find((b) => b.cfg.id === id || b.cfg.name === id)
  if (!hit) throw new Error(`Use --bot <id>. Bots: ${list.map((b) => b.cfg.id).join(', ')}`)
  return hit
}

export function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const settings = loadStandaloneSettings(argValue(args, '--config') ?? 'settings.json')
  const only = argValue(args, '--bot')
  const bots = only ? [pickBot(settings, only)] : settings.bots
  const orca: OrcaClient = new OrcaCli(resolveOrcaBinary(settings.orcaCli))
  const servers: BotServer[] = []
  for (const b of bots) {
    const server = new BotServer(b.cfg, {
      orca,
      dataDir: b.dataDir,
      getAudioKey: () => process.env[b.apiKeyEnv]?.trim() || null,
      onEvent: (msg) => console.log(`[${b.cfg.id}] ${msg}`)
    })
    await server.start()
    servers.push(server)
    console.log(`[${b.cfg.id}] bot "${b.cfg.name}" em http://${b.cfg.host}:${b.cfg.port}  (URL pública: ${b.cfg.publicUrl})`)
  }
  const stop = async () => {
    await Promise.all(servers.map((s) => s.stop()))
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

// import.meta.main: só roda quando chamado direto (não quando importado pela CLI de admin ou testes).
if ((import.meta as { main?: boolean }).main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
