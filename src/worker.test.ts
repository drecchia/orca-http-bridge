// `orca plugin test .`: the real worker on a fake Orca host, with a fake Orca CLI.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { activateWithDeps, deactivate } from './worker.ts'
import { FakeOrca, freePort, tmpDir, waitFor } from '../tests/helpers.ts'

const BOTS = [
  { id: 'bot-a-id', name: 'BotA' },
  { id: 'bot-b-id', name: 'BotB' }
]

async function setupWorker(storage: Record<string, unknown> = {}, retryDelaysMs?: number[]) {
  const fake = new FakeOrca()
  const dataRoot = tmpDir('hb-plugin-')
  const host = mockHost({ storage: storage as never, results: { 'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'BotB', terminals: [] } } })
  const worker = await mountWorker(
    { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, { orca: () => fake, listBots: async () => BOTS, dataRoot, retryDelaysMs }), deactivate },
    { host }
  )
  return { worker, host, fake, dataRoot }
}

test('enables HTTP for one bot only; a link for bot A does not open bot B', async () => {
  const { worker, host } = await setupWorker()
  const [pa, pb] = [await freePort(), await freePort()]
  const a = { botId: 'bot-a-id', name: 'BotA' }
  const b = { botId: 'bot-b-id', name: 'BotB' }

  const va = await worker.request('http.getBot', a)
  assert.equal(va.configured, false)
  assert.equal(va.status, 'stopped')

  await worker.request('http.saveConfig', { ...a, config: { ...va.config, port: pa, publicUrl: 'https://a.example.com' } })
  const vb = await worker.request('http.getBot', b)
  await worker.request('http.saveConfig', { ...b, config: { ...vb.config, port: pb } })
  // A duplicate port is rejected.
  await assert.rejects(worker.request('http.saveConfig', { ...b, config: { ...vb.config, port: pa } }), /port/i)

  const onA = await worker.request('http.setEnabled', { ...a, enabled: true })
  assert.equal(onA.status, 'running', String(onA.error))
  const onB = await worker.request('http.setEnabled', { ...b, enabled: true })
  assert.equal(onB.status, 'running', String(onB.error))

  const { link, view } = await worker.request('http.addPerson', { ...a, personName: 'Ana' })
  assert.match(link, /^https:\/\/a\.example\.com\/#t=[A-Za-z0-9_-]{43}$/)
  assert.equal(view.people.length, 1)
  assert.ok(!JSON.stringify(view).includes(link.split('#t=')[1]))
  const token = link.split('#t=')[1]

  const meA = await fetch(`http://127.0.0.1:${pa}/api/me`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(meA.status, 200)
  const meB = await fetch(`http://127.0.0.1:${pb}/api/me`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(meB.status, 401)
  assert.equal((await worker.request('http.getBot', b)).people.length, 0)

  // Revoking closes the link.
  await worker.request('http.revokePerson', { ...a, userId: view.people[0].id })
  assert.equal((await fetch(`http://127.0.0.1:${pa}/api/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 401)

  // The audio key goes to the plugin secrets, per bot.
  const withKey = await worker.request('http.setAudioKey', { ...a, key: 'sk-test' })
  assert.equal(withKey.audioKeySet, true)
  assert.equal(host.data().secrets['audioKey.bot-a-id'], 'sk-test')
  assert.equal((await worker.request('http.getBot', b)).audioKeySet, false)

  // Disabling closes the port.
  const off = await worker.request('http.setEnabled', { ...a, enabled: false })
  assert.equal(off.status, 'stopped')
  await assert.rejects(fetch(`http://127.0.0.1:${pa}/api/me`))

  const stored = host.data().storage.bots as Record<string, { enabled: boolean }>
  assert.equal(stored['bot-a-id'].enabled, false)
  assert.equal(stored['bot-b-id'].enabled, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  await assert.rejects(fetch(`http://127.0.0.1:${pb}/api/me`))
})

test('an enabled bot comes back up when the worker restarts; the focused bot comes from the workspace', async () => {
  const port = await freePort()
  const first = await setupWorker()
  const v = await first.worker.request('http.getBot', { botId: 'bot-b-id', name: 'BotB' })
  await first.worker.request('http.saveConfig', { botId: 'bot-b-id', name: 'BotB', config: { ...v.config, port } })
  await first.worker.request('http.setEnabled', { botId: 'bot-b-id', name: 'BotB', enabled: true })
  const saved = first.host.data().storage
  await first.worker.deactivate()

  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`))

  // New worker (Orca restarted or recreated the worker): the server comes back on its own, without anyone opening the panel.
  const second = await setupWorker(saved)
  const health = await fetch(`http://127.0.0.1:${port}/healthz`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, bot: 'BotB' })
  const again = await second.worker.request('http.getBot', { botId: 'bot-b-id', name: 'BotB' })
  assert.equal(again.status, 'running')
  const bar = second.host.callsOf('statusBar.update').at(-1) as { id: string; text: string; tone: string }
  assert.equal(bar.id, 'http-status')
  assert.equal(bar.text, 'HTTP: 1 active')
  assert.equal(bar.tone, 'success')
  assert.deepEqual(second.worker.refusals, [])
  assert.deepEqual(await second.worker.request('http.focusedBot'), { kind: 'bot', bot: { id: 'bot-b-id', name: 'BotB' } })
  await second.worker.deactivate()
})

test('a busy port becomes a clear error without crashing the worker', async () => {
  const { worker } = await setupWorker()
  const port = await freePort()
  const net = await import('node:net')
  const blocker = net.createServer()
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()))
  const v = await worker.request('http.getBot', { botId: 'bot-a-id', name: 'BotA' })
  await worker.request('http.saveConfig', { botId: 'bot-a-id', name: 'BotA', config: { ...v.config, port } })
  const on = await worker.request('http.setEnabled', { botId: 'bot-a-id', name: 'BotA', enabled: true })
  assert.equal(on.status, 'error')
  assert.match(String(on.error), /Port in use/)
  await new Promise((r) => blocker.close(r))
  await worker.deactivate()
})

test('idempotent start: enabling again or two concurrent starts neither restart nor fight over the port', async () => {
  const { worker } = await setupWorker()
  const port = await freePort()
  const a = { botId: 'bot-a-id', name: 'BotA' }
  const v = await worker.request('http.getBot', a)
  await worker.request('http.saveConfig', { ...a, config: { ...v.config, port } })
  const both = await Promise.all([worker.request('http.setEnabled', { ...a, enabled: true }), worker.request('http.setEnabled', { ...a, enabled: true })])
  for (const r of both) assert.equal(r.status, 'running', String(r.error))
  await worker.request('http.setEnabled', { ...a, enabled: true })
  await worker.request('http.saveConfig', { ...a, config: { ...v.config, port } }) // same config
  assert.equal(worker.logs.filter((l) => /HTTP active/.test(l)).length, 1)
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200)
  // New config: now it does restart.
  await worker.request('http.saveConfig', { ...a, config: { ...v.config, port, welcome: 'Hi' } })
  assert.equal(worker.logs.filter((l) => /HTTP active/.test(l)).length, 2)
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200)
  await worker.deactivate()
})

test('port held (EADDRINUSE) on restart: retries on its own and starts once the port is free', async () => {
  const port = await freePort()
  const net = await import('node:net')
  const blocker = net.createServer()
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()))
  const storage = { bots: { 'bot-a-id': { name: 'BotA', enabled: true, config: { port } } } }
  const { worker } = await setupWorker(storage, [50, 50, 100, 100, 200, 200, 400])
  const first = await worker.request('http.getBot', { botId: 'bot-a-id', name: 'BotA' })
  assert.equal(first.status, 'error')
  assert.match(String(first.error), /Port in use.*Retrying/)
  assert.ok(worker.logs.some((l) => /failed to start .*EADDRINUSE/.test(l)), worker.logs.join('\n'))
  await new Promise((r) => blocker.close(r))
  await waitFor(async () => (await worker.request('http.getBot', { botId: 'bot-a-id', name: 'BotA' })).status === 'running')
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200)
  assert.ok(worker.posts.some((p) => p.event === 'http.changed'))
  await worker.deactivate()
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`))
})

test('disabling cancels the pending retries', async () => {
  const port = await freePort()
  const net = await import('node:net')
  const blocker = net.createServer()
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()))
  const storage = { bots: { 'bot-a-id': { name: 'BotA', enabled: true, config: { port } } } }
  const { worker } = await setupWorker(storage, [100, 100, 100])
  const off = await worker.request('http.setEnabled', { botId: 'bot-a-id', name: 'BotA', enabled: false })
  assert.equal(off.status, 'stopped')
  await new Promise((r) => blocker.close(r))
  await new Promise((r) => setTimeout(r, 300))
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`))
  await worker.deactivate()
})
