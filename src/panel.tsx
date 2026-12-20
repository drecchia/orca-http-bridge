// The plugin's "HTTP" panel: shows only ONE bot at a time (the one open in the sidebar, or the one
// picked from the list) and turns the HTTP bridge on/off just for it, with its own settings, people and links.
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
    // No known focus: the owner picks the bot from the list.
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
  if (v.status === 'running') return <Badge tone="success">Active</Badge>
  if (v.status === 'error') return <Badge tone="danger">Error</Badge>
  return <Badge tone="neutral">Off</Badge>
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
        label="HTTP enabled for this bot"
        checked={v.enabled}
        disabled={isBusy}
        onChange={(on) =>
          void run(async () => showView(await plugin.request('http.setEnabled', { botId: bot.id, name: bot.name, enabled: on }), false))
        }
      />
      {v.error ? <Callout tone="danger" title="Failed to start">{v.error}</Callout> : null}
      <Text muted size="xs">
        Local: {v.localUrl} · Public: {v.config.publicUrl}
      </Text>
    </Stack>
  )
}

function configTab(v: BotView, d: Draft, isBusy: boolean) {
  const bot = currentBot()!
  const save = () =>
    run(async () => {
      showView(await plugin.request('http.saveConfig', { botId: bot.id, name: bot.name, config: fromDraft(d, v.config) }), true)
      set(notice, v.enabled ? 'Saved. This bot\'s server restarted with the new settings.' : 'Saved.')
    })
  return (
    <Stack gap="md">
      <Row gap="sm">
        <Input label="Port" value={d.port} onChange={(x) => edit({ port: x })} />
        <Input label="Max response time (s)" value={d.timeoutSec} onChange={(x) => edit({ timeoutSec: x })} />
      </Row>
      <Input label="Public URL (Cloudflare Tunnel)" placeholder="https://bot.example.com" value={d.publicUrl} onChange={(x) => edit({ publicUrl: x })} />
      <Input label="Display name" value={d.displayName} onChange={(x) => edit({ displayName: x })} />
      <Textarea label="Welcome text" rows={3} value={d.welcome} onChange={(x) => edit({ welcome: x })} />
      <Collapsible title="Limits & conversations">
        <Stack gap="sm">
          <Input label="Max characters per message" value={d.maxMessageChars} onChange={(x) => edit({ maxMessageChars: x })} />
          <Input label="Messages per minute (per person)" value={d.messagesPerMinute} onChange={(x) => edit({ messagesPerMinute: x })} />
          <Input label="Max conversations per person" value={d.maxConversationsPerUser} onChange={(x) => edit({ maxConversationsPerUser: x })} />
          <Input label="Archive conversations idle for (days, 0 = never)" value={d.archiveAfterDays} onChange={(x) => edit({ archiveAfterDays: x })} />
          <Switch label="Automatic title (start of the first message)" checked={d.autoTitle} onChange={(x) => edit({ autoTitle: x })} />
        </Stack>
      </Collapsible>
      <Collapsible title="Voice messages">
        <Stack gap="sm">
          <Switch label="Accept audio (transcribed before it reaches the bot)" checked={d.audioEnabled} onChange={(x) => edit({ audioEnabled: x })} />
          <Select
            label="Provider"
            value={d.audioProvider}
            options={[{ value: 'openrouter', label: 'OpenRouter' }, { value: 'openai', label: 'OpenAI' }]}
            onChange={(x) => edit({ audioProvider: x === 'openai' ? 'openai' : 'openrouter' })}
          />
          <Input label="Model (empty = default)" placeholder={d.audioProvider === 'openai' ? 'gpt-transcribe' : 'openai/whisper-large-v3'} value={d.audioModel} onChange={(x) => edit({ audioModel: x })} />
          <Row gap="sm">
            <Input label="Max duration (s)" value={d.audioMaxSeconds} onChange={(x) => edit({ audioMaxSeconds: x })} />
            <Input label="Max size (MB)" value={d.audioMaxMb} onChange={(x) => edit({ audioMaxMb: x })} />
          </Row>
          <Input label="Endpoint (optional, OpenAI-compatible)" value={d.audioEndpoint} onChange={(x) => edit({ audioEndpoint: x })} />
          <Row gap="sm" align="end">
            <Input label={v.audioKeySet ? 'Transcription key (saved)' : 'Transcription key'} type="password" value={read(audioKey)} onChange={(x) => set(audioKey, x)} />
            <Button
              variant="outline"
              disabled={isBusy}
              onPress={() =>
                run(async () => {
                  showView(await plugin.request('http.setAudioKey', { botId: bot.id, name: bot.name, key: read(audioKey) }), false)
                  set(notice, read(audioKey).trim() ? 'Key saved in the plugin secrets.' : 'Key deleted.')
                  set(audioKey, '')
                })
              }
            >
              {read(audioKey).trim() ? 'Save key' : 'Delete key'}
            </Button>
          </Row>
        </Stack>
      </Collapsible>
      <Collapsible title="Images & files">
        <Stack gap="sm">
          <Switch label="Accept images" checked={d.imagesEnabled} onChange={(x) => edit({ imagesEnabled: x })} />
          <Row gap="sm">
            <Input label="Max image size (MB)" value={d.imagesMaxMb} onChange={(x) => edit({ imagesMaxMb: x })} />
            <Input label="Types" value={d.imagesTypes} onChange={(x) => edit({ imagesTypes: x })} />
          </Row>
          <Switch label="Accept files" checked={d.filesEnabled} onChange={(x) => edit({ filesEnabled: x })} />
          <Row gap="sm">
            <Input label="Max file size (MB)" value={d.filesMaxMb} onChange={(x) => edit({ filesMaxMb: x })} />
            <Input label="Types" value={d.filesTypes} onChange={(x) => edit({ filesTypes: x })} />
          </Row>
          <Text muted size="xs">Attachments are stored in {v.dataDir}</Text>
        </Stack>
      </Collapsible>
      <Row gap="sm">
        <Button disabled={isBusy} onPress={save}>Save</Button>
        <Button variant="ghost" disabled={isBusy} onPress={() => set(draft, toDraft(v.config))}>Undo</Button>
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
      if (!name) throw new Error('Enter the person\'s name.')
      const r = await plugin.request('http.addPerson', { botId: bot.id, name: bot.name, personName: name })
      showView(r.view, false)
      set(newLink, { person: name, link: r.link })
      set(personName, '')
    })
  return (
    <Stack gap="md">
      <Row gap="sm" align="end">
        <Input label="Person's name" value={read(personName)} onChange={(x) => set(personName, x)} onSubmit={() => void add()} />
        <Button disabled={isBusy} onPress={add}>Generate link</Button>
      </Row>
      {link ? (
        <Callout tone="accent" title={`Link for ${link.person}`}>
          <Stack gap="xs">
            <Code block>{link.link}</Code>
            <Text size="xs">Copy it now and send it only to this person: the link will not be shown again (only its hash is stored).</Text>
          </Stack>
        </Callout>
      ) : null}
      {v.people.length === 0 ? (
        <EmptyState title="No one yet" description="Generate a link for each person who will chat with this bot." icon="link" />
      ) : (
        <Stack gap="xs">
          {v.people.map((p) => (
            <Row key={p.id} justify="between" gap="sm">
              <Stack gap="none">
                <Text weight="medium">{p.name}</Text>
                <Text muted size="xs">
                  {p.id} · {p.revoked ? `revoked ${p.revokedAt?.slice(0, 10) ?? ''}` : `created ${p.createdAt.slice(0, 10)}`}
                </Text>
              </Stack>
              {p.revoked ? (
                <Badge tone="neutral">Revoked</Badge>
              ) : (
                <Button
                  variant="outline"
                  tone="danger"
                  size="sm"
                  disabled={isBusy}
                  onPress={() => run(async () => showView(await plugin.request('http.revokePerson', { botId: bot.id, name: bot.name, userId: p.id }), false))}
                >
                  Revoke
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
        label="Orca bot"
        placeholder="Choose a bot"
        value={read(selected) || undefined}
        options={list.map((b) => ({ value: b.id, label: b.name }))}
        onChange={selectBot}
      />
      {read(botsError) ? <Callout tone="warning">{read(botsError)}</Callout> : null}
      {err ? <Callout tone="danger">{err}</Callout> : null}
      {info ? <Callout tone="success">{info}</Callout> : null}
      {!read(selected) ? (
        <EmptyState title="Choose a bot" description="Open a bot in the Orca sidebar or pick one from the list above. HTTP is turned on per bot." icon="globe" />
      ) : !v || !d ? (
        <Spinner label="Loading" />
      ) : (
        <Stack gap="md">
          {header(v, isBusy)}
          <Tabs label="Sections" value={read(tab)} onChange={(x) => set(tab, x)}>
            <Tab value="config" label="Settings">
              {configTab(v, d, isBusy)}
            </Tab>
            <Tab value="people" label={`People & links (${v.people.filter((p) => !p.revoked).length})`}>
              {peopleTab(v, isBusy)}
            </Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}
