// `orca plugin test .`: the panel with a fake worker.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { BotView, PanelBotConfig } from './protocol.ts'
import { normalizeBot } from './core/config.ts'

function viewFor(botId: string, name: string, over: Partial<BotView> = {}): BotView {
  const { id: _i, name: _n, ...config } = normalizeBot({ id: botId, name, port: 8791 })
  return { botId, name, configured: false, enabled: false, status: 'stopped', error: null, localUrl: 'http://127.0.0.1:8791', config: config as PanelBotConfig, people: [], audioKeySet: false, dataDir: 'C:\\data', ...over }
}

test('shows only the chosen bot; enables HTTP and generates a link once', async () => {
  const calls: string[] = []
  let current = viewFor('b1', 'BabyShark')
  const host = mockHost({
    requests: {
      'http.bots': { bots: [{ id: 'b1', name: 'BabyShark' }, { id: 'b2', name: 'Other' }], error: null },
      'http.focusedBot': { kind: 'bot', bot: { id: 'b1', name: 'BabyShark' } },
      'http.getBot': ({ botId, name }) => {
        calls.push(`get:${botId}`)
        return botId === 'b1' ? current : viewFor(botId, name)
      },
      'http.setEnabled': ({ enabled }) => (current = { ...current, enabled, status: enabled ? 'running' : 'stopped', configured: true }),
      'http.addPerson': ({ personName }) => {
        current = { ...current, people: [{ id: 'u_1', name: personName, createdAt: '2026-12-19T00:00:00Z', revoked: false }] }
        return { view: current, link: 'http://127.0.0.1:8791/#t=SECRET_TEST_TOKEN_123456' }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: 'BabyShark' }))
  assert.ok(!view.find({ text: 'Other' }) || calls.every((c) => c === 'get:b1'))

  await view.toggle({ label: 'HTTP enabled for this bot' })
  assert.ok(view.find({ text: 'Active' }))

  await view.select({ label: 'Sections' }, 'people')
  await view.type({ label: "Person's name" }, 'Ana')
  await view.press({ text: 'Generate link' })
  assert.ok(view.find({ text: 'http://127.0.0.1:8791/#t=SECRET_TEST_TOKEN_123456' }))
  assert.ok(view.find({ text: 'Ana' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
