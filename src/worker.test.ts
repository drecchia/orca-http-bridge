// `orca plugin test .`: o worker real sobre um host falso do Orca, com um Orca CLI falso.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { activateWithDeps, deactivate } from './worker.ts'
import { FakeOrca, freePort, tmpDir } from '../tests/helpers.ts'

const BOTS = [
  { id: 'bot-a-id', name: 'BotA' },
  { id: 'bot-b-id', name: 'BotB' }
]

async function setupWorker(storage: Record<string, unknown> = {}) {
  const fake = new FakeOrca()
  const dataRoot = tmpDir('hb-plugin-')
  const host = mockHost({ storage: storage as never, results: { 'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'BotB', terminals: [] } } })
  const worker = await mountWorker(
    { default: (orca: never) => activateWithDeps(orca, { orca: () => fake, listBots: async () => BOTS, dataRoot }), deactivate },
    { host }
  )
  return { worker, host, fake, dataRoot }
}

test('liga o HTTP só para um bot; link do bot A não abre o bot B', async () => {
  const { worker, host } = await setupWorker()
  const [pa, pb] = [await freePort(), await freePort()]
  const a = { botId: 'bot-a-id', name: 'BotA' }
  const b = { botId: 'bot-b-id', name: 'BotB' }

  const va = await worker.request('http.getBot', a)
  assert.equal(va.configured, false)
  assert.equal(va.status, 'stopped')

  await worker.request('http.saveConfig', { ...a, config: { ...va.config, port: pa, publicUrl: 'https://a.exemplo.com' } })
  const vb = await worker.request('http.getBot', b)
  await worker.request('http.saveConfig', { ...b, config: { ...vb.config, port: pb } })
  // Porta repetida é recusada.
  await assert.rejects(worker.request('http.saveConfig', { ...b, config: { ...vb.config, port: pa } }), /porta/i)

  const onA = await worker.request('http.setEnabled', { ...a, enabled: true })
  assert.equal(onA.status, 'running', String(onA.error))
  const onB = await worker.request('http.setEnabled', { ...b, enabled: true })
  assert.equal(onB.status, 'running', String(onB.error))

  const { link, view } = await worker.request('http.addPerson', { ...a, personName: 'Ana' })
  assert.match(link, /^https:\/\/a\.exemplo\.com\/#t=[A-Za-z0-9_-]{43}$/)
  assert.equal(view.people.length, 1)
  assert.ok(!JSON.stringify(view).includes(link.split('#t=')[1]))
  const token = link.split('#t=')[1]

  const meA = await fetch(`http://127.0.0.1:${pa}/api/me`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(meA.status, 200)
  const meB = await fetch(`http://127.0.0.1:${pb}/api/me`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(meB.status, 401)
  assert.equal((await worker.request('http.getBot', b)).people.length, 0)

  // Revogar fecha o link.
  await worker.request('http.revokePerson', { ...a, userId: view.people[0].id })
  assert.equal((await fetch(`http://127.0.0.1:${pa}/api/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 401)

  // Chave de áudio vai para os secrets do plugin, por bot.
  const withKey = await worker.request('http.setAudioKey', { ...a, key: 'sk-teste' })
  assert.equal(withKey.audioKeySet, true)
  assert.equal(host.data().secrets['audioKey.bot-a-id'], 'sk-teste')
  assert.equal((await worker.request('http.getBot', b)).audioKeySet, false)

  // Desligar fecha a porta.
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

test('o bot ligado volta a subir quando o worker reinicia; bot focado vem do workspace', async () => {
  const port = await freePort()
  const first = await setupWorker()
  const v = await first.worker.request('http.getBot', { botId: 'bot-b-id', name: 'BotB' })
  await first.worker.request('http.saveConfig', { botId: 'bot-b-id', name: 'BotB', config: { ...v.config, port } })
  await first.worker.request('http.setEnabled', { botId: 'bot-b-id', name: 'BotB', enabled: true })
  const saved = first.host.data().storage
  await first.worker.deactivate()

  const second = await setupWorker(saved)
  const again = await second.worker.request('http.getBot', { botId: 'bot-b-id', name: 'BotB' })
  assert.equal(again.status, 'running')
  assert.deepEqual(await second.worker.request('http.focusedBot'), { kind: 'bot', bot: { id: 'bot-b-id', name: 'BotB' } })
  await second.worker.deactivate()
})

test('porta ocupada vira erro claro, sem derrubar o worker', async () => {
  const { worker } = await setupWorker()
  const port = await freePort()
  const net = await import('node:net')
  const blocker = net.createServer()
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()))
  const v = await worker.request('http.getBot', { botId: 'bot-a-id', name: 'BotA' })
  await worker.request('http.saveConfig', { botId: 'bot-a-id', name: 'BotA', config: { ...v.config, port } })
  const on = await worker.request('http.setEnabled', { botId: 'bot-a-id', name: 'BotA', enabled: true })
  assert.equal(on.status, 'error')
  assert.match(String(on.error), /Porta em uso/)
  await new Promise((r) => blocker.close(r))
  await worker.deactivate()
})
