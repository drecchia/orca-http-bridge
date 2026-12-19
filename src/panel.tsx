// Painel "HTTP" do plugin: mostra só UM bot por vez (o aberto na barra lateral, ou o escolhido
// na lista) e liga/desliga o bridge HTTP só para ele, com config, pessoas e links dele.
import {
  atom,
  Badge,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { BotView, OrcaBot, PanelBotConfig } from './protocol.ts'

const MB = 1024 * 1024

type Draft = {
  port: string
  publicUrl: string
  displayName: string
  welcome: string
  timeoutSec: string
  maxMessageChars: string
  messagesPerMinute: string
  maxConversationsPerUser: string
  archiveAfterDays: string
  autoTitle: boolean
  audioEnabled: boolean
  audioProvider: 'openrouter' | 'openai'
  audioModel: string
  audioEndpoint: string
  audioMaxSeconds: string
  audioMaxMb: string
  imagesEnabled: boolean
  imagesMaxMb: string
  imagesTypes: string
  filesEnabled: boolean
  filesMaxMb: string
  filesTypes: string
}

const bots = atom<OrcaBot[]>([])
const botsError = atom<string | null>(null)
const selected = atom<string>('selectedBot', '', { persist: 'plugin' })
const view = atom<BotView | null>(null)
const draft = atom<Draft | null>(null)
const busy = atom(false)
const error = atom<string | null>(null)
const notice = atom<string | null>(null)
const newLink = atom<{ person: string; link: string } | null>(null)
const personName = atom('')
const audioKey = atom('')
const tab = atom<string>('tab', 'config', { persist: 'plugin' })

function toDraft(c: PanelBotConfig): Draft {
  return {
    port: String(c.port),
    publicUrl: c.publicUrl,
    displayName: c.displayName,
    welcome: c.welcome,
    timeoutSec: String(c.timeoutSec),
    maxMessageChars: String(c.limits.maxMessageChars),
    messagesPerMinute: String(c.limits.messagesPerMinute),
    maxConversationsPerUser: String(c.limits.maxConversationsPerUser),
    archiveAfterDays: String(c.conversations.archiveAfterDays),
    autoTitle: c.conversations.autoTitle,
    audioEnabled: c.audio.enabled,
    audioProvider: c.audio.provider,
    audioModel: c.audio.model,
    audioEndpoint: c.audio.endpoint,
    audioMaxSeconds: String(c.audio.maxSeconds),
    audioMaxMb: String(+(c.audio.maxBytes / MB).toFixed(2)),
    imagesEnabled: c.attachments.images.enabled,
    imagesMaxMb: String(+(c.attachments.images.maxBytes / MB).toFixed(2)),
    imagesTypes: c.attachments.images.types.join(', '),
    filesEnabled: c.attachments.files.enabled,
    filesMaxMb: String(+(c.attachments.files.maxBytes / MB).toFixed(2)),
    filesTypes: c.attachments.files.types.join(', ')
  }
}

function fromDraft(d: Draft, base: PanelBotConfig): PanelBotConfig {
  const n = (s: string) => Number(s.trim())
  const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean)
  return {
    ...base,
    port: n(d.port),
    publicUrl: d.publicUrl.trim(),
    displayName: d.displayName.trim(),
    welcome: d.welcome,
    timeoutSec: n(d.timeoutSec),
    limits: { maxMessageChars: n(d.maxMessageChars), messagesPerMinute: n(d.messagesPerMinute), maxConversationsPerUser: n(d.maxConversationsPerUser) },
    conversations: { archiveAfterDays: n(d.archiveAfterDays), autoTitle: d.autoTitle },
    audio: { enabled: d.audioEnabled, provider: d.audioProvider, model: d.audioModel.trim(), endpoint: d.audioEndpoint.trim(), maxSeconds: n(d.audioMaxSeconds), maxBytes: Math.round(n(d.audioMaxMb) * MB) },
    attachments: {
      images: { enabled: d.imagesEnabled, maxBytes: Math.round(n(d.imagesMaxMb) * MB), types: list(d.imagesTypes) },
      files: { enabled: d.filesEnabled, maxBytes: Math.round(n(d.filesMaxMb) * MB), types: list(d.filesTypes) },
      maxPerMessage: base.attachments.maxPerMessage
    }
  }
}

function edit(patch: Partial<Draft>): void {
  const d = read(draft)
  if (d) set(draft, { ...d, ...patch })
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function currentBot(): OrcaBot | null {
  const id = read(selected)
  return read(bots).find((b) => b.id === id) ?? null
}

function showView(v: BotView, resetDraft: boolean): void {
  set(view, v)
  if (resetDraft || !read(draft)) set(draft, toDraft(v.config))
}

async function run(fn: () => Promise<void>): Promise<void> {
  set(busy, true)
  set(error, null)
  set(notice, null)
  try {
    await fn()
  } catch (err) {
    set(error, errText(err))
  } finally {
    set(busy, false)
  }
}

async function loadBot(resetDraft = true): Promise<void> {
  const bot = currentBot()
  if (!bot) {
    set(view, null)
    set(draft, null)
    return
  }
  try {
    const v = await plugin.request('http.getBot', { botId: bot.id, name: bot.name })
    if (read(selected) === bot.id) showView(v, resetDraft)
  } catch (err) {
    set(error, errText(err))
  }
}

function selectBot(id: string): void {
  if (id === read(selected)) return
  set(selected, id)
  set(newLink, null)
  set(error, null)
  set(notice, null)
  set(view, null)
  set(draft, null)
  void loadBot()
}

async function loadBots(): Promise<void> {
  const r = await plugin.request('http.bots')
  set(bots, r.bots)
  set(botsError, r.error)
  if (!r.bots.some((b) => b.id === read(selected))) set(selected, '')
  await loadBot()
}

async function followFocus(): Promise<void> {
  try {
    const f = await plugin.request('http.focusedBot')
    if (f.kind === 'bot') {
      if (!read(bots).some((b) => b.id === f.bot.id)) set(bots, [...read(bots), f.bot])
      selectBot(f.bot.id)
    }
  } catch {
    // Sem foco conhecido: o dono escolhe o bot na lista.
  }
}

export function setup(ctx: PanelContext): void {
  void loadBots().then(followFocus)
  ctx.subscriptions.push(on('workspace.changed', () => void followFocus()))
  ctx.subscriptions.push(
    plugin.on('http.changed', (p) => {
      if (p.botId === read(selected)) void loadBot(false)
    })
  )
}

function statusBadge(v: BotView) {
  if (v.status === 'running') return <Badge tone="success">Ativo</Badge>
  if (v.status === 'error') return <Badge tone="danger">Erro</Badge>
  return <Badge tone="neutral">Desligado</Badge>
}

function header(v: BotView, isBusy: boolean) {
  const bot = currentBot()!
  return (
    <Stack gap="sm">
      <Row justify="between">
        <Heading level={2}>{v.name}</Heading>
        {statusBadge(v)}
      </Row>
      <Switch
        label="HTTP ativo para este bot"
        checked={v.enabled}
        disabled={isBusy}
        onChange={(on) =>
          void run(async () => showView(await plugin.request('http.setEnabled', { botId: bot.id, name: bot.name, enabled: on }), false))
        }
      />
      {v.error ? <Callout tone="danger" title="Não iniciou">{v.error}</Callout> : null}
      <Text muted size="xs">
        Local: {v.localUrl} · Pública: {v.config.publicUrl}
      </Text>
    </Stack>
  )
}

function configTab(v: BotView, d: Draft, isBusy: boolean) {
  const bot = currentBot()!
  const save = () =>
    run(async () => {
      showView(await plugin.request('http.saveConfig', { botId: bot.id, name: bot.name, config: fromDraft(d, v.config) }), true)
      set(notice, v.enabled ? 'Salvo. O servidor deste bot reiniciou com a config nova.' : 'Salvo.')
    })
  return (
    <Stack gap="md">
      <Row gap="sm">
        <Input label="Porta" value={d.port} onChange={(x) => edit({ port: x })} />
        <Input label="Tempo máx. de resposta (s)" value={d.timeoutSec} onChange={(x) => edit({ timeoutSec: x })} />
      </Row>
      <Input label="URL pública (Cloudflare Tunnel)" placeholder="https://bot.exemplo.com" value={d.publicUrl} onChange={(x) => edit({ publicUrl: x })} />
      <Input label="Nome exibido na página" value={d.displayName} onChange={(x) => edit({ displayName: x })} />
      <Textarea label="Boas-vindas" rows={3} value={d.welcome} onChange={(x) => edit({ welcome: x })} />
      <Collapsible title="Limites e conversas">
        <Stack gap="sm">
          <Input label="Máx. caracteres por mensagem" value={d.maxMessageChars} onChange={(x) => edit({ maxMessageChars: x })} />
          <Input label="Mensagens por minuto (por pessoa)" value={d.messagesPerMinute} onChange={(x) => edit({ messagesPerMinute: x })} />
          <Input label="Máx. conversas por pessoa" value={d.maxConversationsPerUser} onChange={(x) => edit({ maxConversationsPerUser: x })} />
          <Input label="Arquivar conversas paradas há (dias, 0 = nunca)" value={d.archiveAfterDays} onChange={(x) => edit({ archiveAfterDays: x })} />
          <Switch label="Título automático (início da 1ª mensagem)" checked={d.autoTitle} onChange={(x) => edit({ autoTitle: x })} />
        </Stack>
      </Collapsible>
      <Collapsible title="Mensagens de voz">
        <Stack gap="sm">
          <Switch label="Aceitar áudio (transcrito antes de ir ao bot)" checked={d.audioEnabled} onChange={(x) => edit({ audioEnabled: x })} />
          <Select
            label="Provedor"
            value={d.audioProvider}
            options={[{ value: 'openrouter', label: 'OpenRouter' }, { value: 'openai', label: 'OpenAI' }]}
            onChange={(x) => edit({ audioProvider: x === 'openai' ? 'openai' : 'openrouter' })}
          />
          <Input label="Modelo (vazio = padrão)" placeholder={d.audioProvider === 'openai' ? 'gpt-transcribe' : 'openai/whisper-large-v3'} value={d.audioModel} onChange={(x) => edit({ audioModel: x })} />
          <Row gap="sm">
            <Input label="Duração máx. (s)" value={d.audioMaxSeconds} onChange={(x) => edit({ audioMaxSeconds: x })} />
            <Input label="Tamanho máx. (MB)" value={d.audioMaxMb} onChange={(x) => edit({ audioMaxMb: x })} />
          </Row>
          <Input label="Endpoint (opcional, compatível com OpenAI)" value={d.audioEndpoint} onChange={(x) => edit({ audioEndpoint: x })} />
          <Row gap="sm" align="end">
            <Input label={v.audioKeySet ? 'Chave de transcrição (salva)' : 'Chave de transcrição'} type="password" value={read(audioKey)} onChange={(x) => set(audioKey, x)} />
            <Button
              variant="outline"
              disabled={isBusy}
              onPress={() =>
                run(async () => {
                  showView(await plugin.request('http.setAudioKey', { botId: bot.id, name: bot.name, key: read(audioKey) }), false)
                  set(notice, read(audioKey).trim() ? 'Chave salva nos secrets do plugin.' : 'Chave apagada.')
                  set(audioKey, '')
                })
              }
            >
              {read(audioKey).trim() ? 'Salvar chave' : 'Apagar chave'}
            </Button>
          </Row>
        </Stack>
      </Collapsible>
      <Collapsible title="Imagens e arquivos">
        <Stack gap="sm">
          <Switch label="Aceitar imagens" checked={d.imagesEnabled} onChange={(x) => edit({ imagesEnabled: x })} />
          <Row gap="sm">
            <Input label="Imagem máx. (MB)" value={d.imagesMaxMb} onChange={(x) => edit({ imagesMaxMb: x })} />
            <Input label="Tipos" value={d.imagesTypes} onChange={(x) => edit({ imagesTypes: x })} />
          </Row>
          <Switch label="Aceitar arquivos" checked={d.filesEnabled} onChange={(x) => edit({ filesEnabled: x })} />
          <Row gap="sm">
            <Input label="Arquivo máx. (MB)" value={d.filesMaxMb} onChange={(x) => edit({ filesMaxMb: x })} />
            <Input label="Tipos" value={d.filesTypes} onChange={(x) => edit({ filesTypes: x })} />
          </Row>
          <Text muted size="xs">Anexos ficam em {v.dataDir}</Text>
        </Stack>
      </Collapsible>
      <Row gap="sm">
        <Button disabled={isBusy} onPress={save}>Salvar</Button>
        <Button variant="ghost" disabled={isBusy} onPress={() => set(draft, toDraft(v.config))}>Desfazer</Button>
      </Row>
    </Stack>
  )
}

function peopleTab(v: BotView, isBusy: boolean) {
  const bot = currentBot()!
  const link = read(newLink)
  const add = () =>
    run(async () => {
      const name = read(personName).trim()
      if (!name) throw new Error('Escreva o nome da pessoa.')
      const r = await plugin.request('http.addPerson', { botId: bot.id, name: bot.name, personName: name })
      showView(r.view, false)
      set(newLink, { person: name, link: r.link })
      set(personName, '')
    })
  return (
    <Stack gap="md">
      <Row gap="sm" align="end">
        <Input label="Nome da pessoa" value={read(personName)} onChange={(x) => set(personName, x)} onSubmit={() => void add()} />
        <Button disabled={isBusy} onPress={add}>Gerar link</Button>
      </Row>
      {link ? (
        <Callout tone="accent" title={`Link de ${link.person}`}>
          <Stack gap="xs">
            <Code block>{link.link}</Code>
            <Text size="xs">Copie agora e mande só para essa pessoa: o link não aparece de novo (guardamos só o hash).</Text>
          </Stack>
        </Callout>
      ) : null}
      {v.people.length === 0 ? (
        <EmptyState title="Ninguém ainda" description="Gere um link para cada pessoa que vai conversar com este bot." icon="link" />
      ) : (
        <Stack gap="xs">
          {v.people.map((p) => (
            <Row key={p.id} justify="between" gap="sm">
              <Stack gap="none">
                <Text weight="medium">{p.name}</Text>
                <Text muted size="xs">
                  {p.id} · {p.revoked ? `revogado ${p.revokedAt?.slice(0, 10) ?? ''}` : `criado ${p.createdAt.slice(0, 10)}`}
                </Text>
              </Stack>
              {p.revoked ? (
                <Badge tone="neutral">Revogado</Badge>
              ) : (
                <Button
                  variant="outline"
                  tone="danger"
                  size="sm"
                  disabled={isBusy}
                  onPress={() => run(async () => showView(await plugin.request('http.revokePerson', { botId: bot.id, name: bot.name, userId: p.id }), false))}
                >
                  Revogar
                </Button>
              )}
            </Row>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

export default function Panel() {
  const list = read(bots)
  const v = read(view)
  const d = read(draft)
  const isBusy = read(busy)
  const err = read(error)
  const info = read(notice)
  return (
    <Stack gap="md">
      <Select
        label="Bot do Orca"
        placeholder="Escolha um bot"
        value={read(selected) || undefined}
        options={list.map((b) => ({ value: b.id, label: b.name }))}
        onChange={selectBot}
      />
      {read(botsError) ? <Callout tone="warning">{read(botsError)}</Callout> : null}
      {err ? <Callout tone="danger">{err}</Callout> : null}
      {info ? <Callout tone="success">{info}</Callout> : null}
      {!read(selected) ? (
        <EmptyState title="Escolha um bot" description="Abra um bot na barra lateral do Orca ou escolha na lista acima. O HTTP é ligado por bot." icon="globe" />
      ) : !v || !d ? (
        <Spinner label="Carregando" />
      ) : (
        <Stack gap="md">
          {header(v, isBusy)}
          <Tabs label="Seções" value={read(tab)} onChange={(x) => set(tab, x)}>
            <Tab value="config" label="Configuração">
              {configTab(v, d, isBusy)}
            </Tab>
            <Tab value="people" label={`Pessoas e links (${v.people.filter((p) => !p.revoked).length})`}>
              {peopleTab(v, isBusy)}
            </Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}
