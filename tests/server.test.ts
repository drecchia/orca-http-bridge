import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { normalizeBot } from '../src/core/config.ts'
import { BotServer, paths } from '../src/core/server.ts'
import { ConversationStore } from '../src/core/conversations.ts'
import { UserStore } from '../src/core/users.ts'
import { FakeOrca, freePort, tmpDir, waitFor } from './helpers.ts'

let orca: FakeOrca
let a: BotServer // bot A
let b: BotServer // bot B, another port and another folder
let baseA = ''
let baseB = ''
let tokA1 = ''
let tokA2 = ''
let tokB = ''
let audioKey: string | null = 'test-key'
let fakeAudio: http.Server
let fakeAudioHits: { auth: string; body: string }[] = []
let fakeAudioStatus = 200

async function call(base: string, method: string, p: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers }
  if (token) h.Authorization = `Bearer ${token}`
  let payload: Buffer | string | undefined
  if (Buffer.isBuffer(body)) payload = body
  else if (body !== undefined) {
    h['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(base + p, { method, headers: h, body: payload as BodyInit | undefined })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text, headers: res.headers }
}

async function replyOf(base: string, token: string, id: string) {
  return waitFor(async () => {
    const r = await call(base, 'GET', `/api/conversations/${id}`, token)
    return !r.json.pending && r.json.messages.some((m: any) => m.role !== 'user') ? r.json : null
  })
}

before(async () => {
  orca = new FakeOrca()
  fakeAudio = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      fakeAudioHits.push({ auth: String(req.headers.authorization), body: Buffer.concat(chunks).toString('latin1') })
      res.writeHead(fakeAudioStatus, { 'Content-Type': 'application/json' })
      res.end(fakeAudioStatus === 200 ? JSON.stringify({ text: ' hello world ' }) : JSON.stringify({ error: { message: 'failed test-key' } }))
    })
  })
  await new Promise<void>((r) => fakeAudio.listen(0, '127.0.0.1', () => r()))
  const audioPort = (fakeAudio.address() as any).port
  const [pa, pb] = [await freePort(), await freePort()]
  const cfgA = normalizeBot({
    id: 'bota', name: 'BotA', port: pa, limits: { messagesPerMinute: 4, maxMessageChars: 50 },
    audio: { enabled: true, endpoint: `http://127.0.0.1:${audioPort}/v1/audio/transcriptions`, maxBytes: 1024 }
  })
  const cfgB = normalizeBot({ id: 'botb', name: 'BotB', port: pb, attachments: { files: { enabled: false } } })
  a = new BotServer(cfgA, { orca, dataDir: tmpDir('hb-a-'), getAudioKey: () => audioKey, pollMs: 10, followCheckMs: 10 })
  b = new BotServer(cfgB, { orca, dataDir: tmpDir('hb-b-'), getAudioKey: () => null, pollMs: 10 })
  await a.start()
  await b.start()
  baseA = `http://127.0.0.1:${pa}`
  baseB = `http://127.0.0.1:${pb}`
  tokA1 = a.users.add('Ana').token
  tokA2 = a.users.add('Beto').token
  tokB = b.users.add('Carla').token
})

after(async () => {
  await a.stop()
  await b.stop()
  await new Promise((r) => fakeAudio.close(r))
})

test('no token or invalid token: 401', async () => {
  assert.equal((await call(baseA, 'GET', '/api/me')).status, 401)
  assert.equal((await call(baseA, 'GET', '/api/me', 'x'.repeat(43))).status, 401)
})

test('bot A token does not work on bot B (and vice versa)', async () => {
  assert.equal((await call(baseA, 'GET', '/api/me', tokA1)).status, 200)
  assert.equal((await call(baseB, 'GET', '/api/me', tokA1)).status, 401)
  assert.equal((await call(baseA, 'GET', '/api/me', tokB)).status, 401)
  assert.equal((await call(baseB, 'GET', '/api/me', tokB)).json.name, 'Carla')
})

test('creates conversation, bot replies, history saved; user B cannot see A\'s conversation', async () => {
  const r = await call(baseA, 'POST', '/api/conversations', tokA1, { text: 'reply only: ok' })
  assert.equal(r.status, 201)
  const id = r.json.conversation.id
  const d = await replyOf(baseA, tokA1, id)
  assert.equal(d.messages[1].role, 'assistant')
  assert.equal(d.messages[1].text, 'echo: reply only: ok')
  assert.equal(d.title, 'reply only: ok')
  // The 1st message goes in the creation body, with the instructions.
  assert.match(orca.sent.at(-1)!, /do NOT use `orca orchestration reply`/)
  assert.match(orca.chats.at(-1)!.title, new RegExp(`hb-${id}`))

  // Second message in the same Orca chat.
  const chatsBefore = orca.chats.length
  const m = await call(baseA, 'POST', `/api/conversations/${id}/messages`, tokA1, { text: 'again' })
  assert.equal(m.status, 202)
  const d2 = await waitFor(async () => {
    const x = (await call(baseA, 'GET', `/api/conversations/${id}`, tokA1)).json
    return x.messages.length === 4 ? x : null
  })
  assert.equal(d2.messages[3].text, 'echo: again')
  assert.equal(orca.chats.length, chatsBefore)

  // Isolation: Beto (same bot) can neither see nor write in Ana's conversation.
  assert.equal((await call(baseA, 'GET', `/api/conversations/${id}`, tokA2)).status, 404)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${id}/messages`, tokA2, { text: 'hi' })).status, 404)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${id}/attachments`, tokA2, Buffer.from('x'), { 'X-Filename': 'a.txt' })).status, 404)
  assert.deepEqual((await call(baseA, 'GET', '/api/conversations', tokA2)).json.conversations, [])
  // Nor can Carla, through bot B.
  assert.equal((await call(baseB, 'GET', `/api/conversations/${id}`, tokB)).status, 404)
  const listA = (await call(baseA, 'GET', '/api/conversations', tokA1)).json.conversations
  assert.ok(listA.some((c: any) => c.id === id))
})

test('extra bot message after the turn (e.g. subagent) shows up in the conversation', async () => {
  const tok = a.users.add('Follow').token
  const id = (await call(baseA, 'POST', '/api/conversations', tok, { text: 'open the file' })).json.conversation.id
  const d = await replyOf(baseA, tok, id)
  assert.equal(d.following, true)
  orca.chats.at(-1)!.entries.push({ kind: 'message', role: 'assistant', text: 'subagent result' })
  const d2 = await waitFor(async () => {
    const x = (await call(baseA, 'GET', `/api/conversations/${id}`, tok)).json
    return x.messages.length === 3 ? x : null
  })
  assert.equal(d2.messages[2].text, 'subagent result')
})

test('message size limit: 413', async () => {
  const r = await call(baseA, 'POST', '/api/conversations', tokA2, {})
  const res = await call(baseA, 'POST', `/api/conversations/${r.json.conversation.id}/messages`, tokA2, { text: 'x'.repeat(51) })
  assert.equal(res.status, 413)
  const big = await call(baseA, 'POST', `/api/conversations/${r.json.conversation.id}/messages`, tokA2, { text: 'y'.repeat(300 * 1024) })
  assert.equal(big.status, 413)
})

test('per-person limit: 429 after N messages per minute; 409 while the bot is replying', async () => {
  const tok = a.users.add('Fast').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  orca.delayMs = 300
  const first = await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'one' })
  assert.equal(first.status, 202)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'two' })).status, 409)
  await replyOf(baseA, tok, c)
  orca.delayMs = 0
  const statuses: number[] = []
  for (let i = 0; i < 4; i++) {
    statuses.push((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: `m${i}` })).status)
    await waitFor(async () => !(await call(baseA, 'GET', `/api/conversations/${c}`, tok)).json.pending)
  }
  assert.deepEqual(statuses, [202, 202, 202, 429])
})

test('attachments: file saved in the bot folder and path quoted; types and images validated', async () => {
  const tok = a.users.add('Attach').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  const up = await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('first line\nsecond'), {
    'X-Filename': encodeURIComponent('../../notes café.txt'), 'Content-Type': 'text/plain'
  })
  assert.equal(up.status, 201)
  assert.equal(up.json.attachment.name, '../../notes café.txt')
  assert.ok(!('path' in up.json.attachment))
  // Forbidden type, fake image, files disabled on bot B.
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('MZ'), { 'X-Filename': 'x.exe' })).status, 415)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('not a png'), { 'X-Filename': 'x.png', 'Content-Type': 'image/png' })).status, 415)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])
  const img = await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, png, { 'X-Filename': 'photo.png', 'Content-Type': 'image/png' })
  assert.equal(img.status, 201)
  const cb = (await call(baseB, 'POST', '/api/conversations', tokB, {})).json.conversation.id
  assert.equal((await call(baseB, 'POST', `/api/conversations/${cb}/attachments`, tokB, Buffer.from('a'), { 'X-Filename': 'a.txt' })).status, 415)

  const send = await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: '', attachmentIds: [up.json.attachment.id, img.json.attachment.id] })
  assert.equal(send.status, 202)
  await replyOf(baseA, tok, c)
  const body = orca.sent.at(-1)!
  const root = path.join(paths(a.deps.dataDir).attachments)
  const fileLine = body.split('\n').find((l) => l.includes('notes'))!
  const filePath = fileLine.slice(2, fileLine.lastIndexOf(' ('))
  assert.ok(filePath.startsWith(root + path.sep), filePath)
  assert.match(path.basename(filePath), /^\d+-[0-9a-f]{8}-notes_caf_\.txt$/)
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'first line\nsecond')
  assert.match(body, /Attached images saved locally/)
  assert.match(body, /Please open the attachment\(s\) above and reply\./)
  // An attachment cannot be used twice.
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'x', attachmentIds: [up.json.attachment.id] })).status, 400)
})

test('audio: transcription via fake endpoint, text with prefix; failures send nothing to the bot', async () => {
  const tok = a.users.add('Voice').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  fakeAudioHits = []
  const r = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('webm-bytes'), { 'Content-Type': 'audio/webm' })
  assert.equal(r.status, 202, r.text)
  await replyOf(baseA, tok, c)
  assert.equal(fakeAudioHits.length, 1)
  assert.equal(fakeAudioHits[0].auth, 'Bearer test-key')
  assert.match(fakeAudioHits[0].body, /name="model"\r\n\r\nopenai\/whisper-large-v3\r\n/)
  assert.match(fakeAudioHits[0].body, /name="response_format"\r\n\r\njson\r\n/)
  assert.match(fakeAudioHits[0].body, /name="file"; filename="voice\.webm"\r\nContent-Type: audio\/webm\r\n\r\nwebm-bytes/)
  assert.match(orca.sent.at(-1)!, /\n\[Voice message, transcribed\] hello world$/)

  const sentBefore = orca.sent.length
  fakeAudioStatus = 500
  const fail = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'audio/webm' })
  assert.equal(fail.status, 502)
  assert.ok(!fail.text.includes('test-key'))
  fakeAudioStatus = 200
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.alloc(2000), { 'Content-Type': 'audio/webm' })).status, 413)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'text/plain' })).status, 415)
  audioKey = null
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'audio/webm' })).status, 503)
  audioKey = 'test-key'
  const cb = (await call(baseB, 'POST', '/api/conversations', tokB, {})).json.conversation.id
  assert.equal((await call(baseB, 'POST', `/api/conversations/${cb}/audio`, tokB, Buffer.from('x'), { 'Content-Type': 'audio/webm' })).status, 400)
  assert.equal(orca.sent.length, sentBefore)
})

test('audio from a file (phone): name extension goes to the provider; 3GP/AMR refused; size limit', async () => {
  const tok = a.users.add('Phone').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  fakeAudioHits = []
  const r = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('m4a-bytes'), {
    'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent('Recording 1 (café).m4a')
  })
  assert.equal(r.status, 202, r.text)
  await replyOf(baseA, tok, c)
  assert.match(fakeAudioHits[0].body, /name="file"; filename="voice\.m4a"\r\nContent-Type: audio\/mp4\r\n\r\nm4a-bytes/)
  // Safari records as audio/mp4 without a name.
  const s2 = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('mp4'), { 'Content-Type': 'audio/mp4' })
  assert.equal(s2.status, 202, s2.text)
  assert.match(fakeAudioHits[1].body, /filename="voice\.m4a"/)
  const bad = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'audio/3gpp', 'X-Filename': 'rec.3gp' })
  assert.equal(bad.status, 415)
  assert.match(bad.json.error, /3GP\/AMR/)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.alloc(2000), { 'X-Filename': 'big.mp3' })).status, 413)
  assert.equal(fakeAudioHits.length, 2)
})

async function detailOf(base: string, token: string, id: string) {
  return (await call(base, 'GET', `/api/conversations/${id}`, token)).json
}

test('queue: enqueues while the bot replies, edits, deletes, reorders and goes out in order after the turn', async () => {
  const tok = a.users.add('Queue').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  orca.delayMs = 400
  try {
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'one' })).status, 202)
    const q = async (text: string) => {
      const r = await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text })
      assert.equal(r.status, 201, r.text)
      assert.equal(r.json.queued, true)
      return r.json.itemId as string
    }
    const two = await q('two')
    const three = await q('three')
    const four = await q('four')
    let d = await detailOf(baseA, tok, c)
    assert.deepEqual(d.queue.map((x: any) => [x.text, x.state]), [['two', 'queued'], ['three', 'queued'], ['four', 'queued']])
    assert.equal(d.maxQueue, 20)

    // Owner: only the conversation owner sees and changes the queue.
    assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/queue`, tokA2)).status, 404)
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tokA2, { text: 'intruder' })).status, 404)
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${three}`, tokA2, { text: 'x' })).status, 404)
    assert.equal((await call(baseA, 'DELETE', `/api/conversations/${c}/queue/${three}`, tokA2)).status, 404)
    assert.equal((await call(baseB, 'GET', `/api/conversations/${c}/queue`, tokB)).status, 404)

    // Edit, size limit, missing item, reorder, delete.
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${three}`, tok, { text: 'three edited' })).status, 200)
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${three}`, tok, { text: 'x'.repeat(51) })).status, 413)
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/q_missing`, tok, { text: 'x' })).status, 404)
    const moved = await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${three}`, tok, { move: 'up' })
    assert.deepEqual(moved.json.queue.map((x: any) => x.text), ['three edited', 'two', 'four'])
    assert.equal((await call(baseA, 'DELETE', `/api/conversations/${c}/queue/${four}`, tok)).status, 200)
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: 'z'.repeat(51) })).status, 413)
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: '  ' })).status, 400)
    void two

    // Drains on its own, in order, one per turn.
    d = await waitFor(async () => {
      const x = await detailOf(baseA, tok, c)
      return !x.pending && x.queue.length === 0 && x.messages.filter((m: any) => m.role === 'assistant').length === 3 ? x : null
    }, 8000)
    assert.deepEqual(d.messages.filter((m: any) => m.role === 'user').map((m: any) => m.text), ['one', 'three edited', 'two'])
    assert.deepEqual(d.messages.filter((m: any) => m.role === 'assistant').map((m: any) => m.text), ['echo: one', 'echo: three edited', 'echo: two'])
    assert.ok(!orca.sent.some((x) => x.endsWith('\nfour')))
    // An item that already went out can no longer be edited.
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${two}`, tok, { text: 'late' })).status, 404)
  } finally {
    orca.delayMs = 0
  }
})

test('queue: item limit, per-minute limit warning on the item, attachments tied to the item', async () => {
  const tok = a.users.add('Full').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  orca.delayMs = 150
  try {
    // 4 messages per minute: 1 direct + 3 from the queue go out; the 4th in the queue gets a warning.
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'm0' })).status, 202)
    for (const t of ['q1', 'q2', 'q3', 'q4']) assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: t })).status, 201)
    const d = await waitFor(async () => {
      const x = await detailOf(baseA, tok, c)
      return !x.pending && x.queue.length === 1 && x.queue[0].warning ? x : null
    }, 8000)
    assert.equal(d.queue[0].text, 'q4')
    assert.equal(d.queue[0].state, 'queued')
    assert.match(d.queue[0].warning, /Messages-per-minute limit/)
    // Fill the queue to the max: the next one is refused.
    for (let i = 1; i < 20; i++) assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: `f${i}` })).status, 201)
    const full = await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: 'too many' })
    assert.equal(full.status, 429)
    assert.match(full.json.error, /queue for this conversation is full/)
  } finally {
    orca.delayMs = 0
  }

  // Attachment in a queue item: leaves the pending list, cannot go in another message, shows on the item.
  const tok2 = a.users.add('AttachQueue').token
  const c2 = (await call(baseA, 'POST', '/api/conversations', tok2, {})).json.conversation.id
  orca.delayMs = 300
  try {
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c2}/messages`, tok2, { text: 'hi' })).status, 202)
    const up = await call(baseA, 'POST', `/api/conversations/${c2}/attachments`, tok2, Buffer.from('data'), { 'X-Filename': 'n.txt' })
    const att = up.json.attachment.id
    const r = await call(baseA, 'POST', `/api/conversations/${c2}/queue`, tok2, { text: 'look', attachmentIds: [att] })
    assert.equal(r.status, 201)
    assert.deepEqual(r.json.queue[0].attachments, [{ id: att, name: 'n.txt', kind: 'file' }])
    const d = await detailOf(baseA, tok2, c2)
    assert.deepEqual(d.pendingAttachments, [])
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c2}/queue`, tok2, { text: 'again', attachmentIds: [att] })).status, 400)
    const done = await waitFor(async () => {
      const x = await detailOf(baseA, tok2, c2)
      return !x.pending && x.queue.length === 0 && x.messages.length === 4 ? x : null
    }, 8000)
    assert.equal(done.messages[2].attachments[0].id, att)
    assert.match(orca.sent.at(-1)!, /n\.txt/)
  } finally {
    orca.delayMs = 0
  }
})

test('queue: after restart, queued items continue and a "sending" item becomes an error (never resent)', async () => {
  const dir = tmpDir('hb-restart-')
  const { user } = new UserStore(paths(dir).users).add('Back')
  const store = new ConversationStore(paths(dir).conversations)
  const c = store.create(user.id)
  const now = new Date().toISOString()
  c.queue.push({ id: 'q_mid', text: 'was going out', attachmentIds: [], state: 'sending', createdAt: now })
  c.queue.push({ id: 'q_queued', text: 'still queued', attachmentIds: [], state: 'queued', createdAt: now })
  store.save(c)
  const port = await freePort()
  const srv = new BotServer(normalizeBot({ id: 'botr', name: 'BotR', port }), { orca, dataDir: dir, getAudioKey: () => null, pollMs: 10 })
  await srv.start()
  try {
    const conv = srv.store.all()[0]
    await waitFor(async () => (!conv.pending && conv.messages.some((m) => m.role === 'assistant') ? true : null))
    assert.deepEqual(conv.queue.map((q) => [q.id, q.state]), [['q_mid', 'error']])
    assert.match(conv.queue[0].error!, /restarted/)
    assert.ok(orca.sent.some((x) => x.endsWith('\nstill queued')))
    assert.ok(!orca.sent.some((x) => x.endsWith('\nwas going out')))
  } finally {
    await srv.stop()
  }
})

test('format guide: sent on chat creation, not repeated; old conversation gets it once only', async () => {
  const dir = tmpDir('hb-fmt-')
  const users = new UserStore(paths(dir).users)
  const { user, token } = users.add('Format')
  // Old conversation: chat already exists in Orca, without the guide mark.
  const store = new ConversationStore(paths(dir).conversations)
  const old = store.create(user.id)
  const port = await freePort()
  const srv = new BotServer(normalizeBot({ id: 'botf', name: 'BotF', port, limits: { messagesPerMinute: 20 } }), { orca, dataDir: dir, getAudioKey: () => null, pollMs: 10 })
  await orca.createChat('BotF', `hb-${old.id}`, 'before')
  srv.store.all()[0].orcaChatId = orca.chats.at(-1)!.id
  await srv.start()
  const base = `http://127.0.0.1:${port}`
  const guide = /Reply format: the user's page renders Markdown[\s\S]*```chart[\s\S]*```mermaid/
  const sendAndWait = async (id: string, text: string) => {
    const n = orca.sent.length
    assert.equal((await call(base, 'POST', `/api/conversations/${id}/messages`, token, { text })).status, 202)
    await waitFor(async () => (orca.sent.length > n && !srv.store.all().find((c) => c.id === id)!.pending ? true : null))
    return orca.sent.at(-1)!
  }
  try {
    // New conversation: the guide goes in the message that creates the chat; the second does not carry it.
    const created = await call(base, 'POST', '/api/conversations', token, { text: 'first' })
    const id = created.json.conversation.id
    await waitFor(async () => (!srv.store.all().find((c) => c.id === id)!.pending ? true : null))
    const first = orca.sent.findLast((x) => x.endsWith('\nfirst'))!
    assert.match(first, guide)
    assert.doesNotMatch(await sendAndWait(id, 'second'), /Reply format/)
    // Old conversation: guide in the next message, once only, and the mark is saved.
    assert.match(await sendAndWait(old.id, 'old 1'), guide)
    assert.doesNotMatch(await sendAndWait(old.id, 'old 2'), /Reply format/)
    assert.equal(JSON.parse(fs.readFileSync(path.join(paths(dir).conversations, `${old.id}.json`), 'utf8')).formatNote, 1)
    // The conversation detail does not expose the mark.
    assert.ok(!('formatNote' in (await call(base, 'GET', `/api/conversations/${old.id}`, token)).json))
  } finally {
    await srv.stop()
  }
})

test('attached image: only the conversation owner can download; listed type, no-store, nosniff; path outside the folder = 404', async () => {
  const { user, token: tok } = a.users.add('Photo')
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')])
  const img = (await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, png, { 'X-Filename': 'f.png', 'Content-Type': 'image/png' })).json.attachment
  const txt = (await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('t'), { 'X-Filename': 't.txt' })).json.attachment
  const res = await fetch(`${baseA}/api/conversations/${c}/attachments/${img.id}`, { headers: { Authorization: `Bearer ${tok}` } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/png')
  assert.equal(res.headers.get('cache-control'), 'private, no-store')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), png)
  // Another person on the same bot, no token, another bot: 404/401.
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${img.id}`, tokA2)).status, 404)
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${img.id}`)).status, 401)
  assert.equal((await call(baseB, 'GET', `/api/conversations/${c}/attachments/${img.id}`, tokB)).status, 404)
  // File that is not an image, and missing id: 404.
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${txt.id}`, tok)).status, 404)
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/a_nada`, tok)).status, 404)
  // Path tampered to point outside the conversation folder (or SVG): 404, nothing is read.
  const conv = a.store.getOwned(c, user.id)!
  const att = conv.attachments.find((x) => x.id === img.id)!
  const original = att.path
  const outside = path.join(tmpDir('hb-outside-'), 'x.png')
  fs.writeFileSync(outside, png)
  att.path = outside
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${img.id}`, tok)).status, 404)
  att.path = path.join(path.dirname(original), '..', path.basename(original))
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${img.id}`, tok)).status, 404)
  att.path = original.replace(/\.png$/, '.svg')
  fs.writeFileSync(att.path, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${img.id}`, tok)).status, 404)
  att.path = original
})

test('revoked link stops working at once', async () => {
  const { user, token } = a.users.add('Temp')
  assert.equal((await call(baseA, 'GET', '/api/me', token)).status, 200)
  a.users.revoke(user.id)
  assert.equal((await call(baseA, 'GET', '/api/me', token)).status, 401)
  // users.json stores only the hash.
  const raw = fs.readFileSync(paths(a.deps.dataDir).users, 'utf8')
  assert.ok(!raw.includes(token))
})

test('page, security headers, no path traversal', async () => {
  const page = await call(baseA, 'GET', '/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/)
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  assert.equal((await call(baseA, 'GET', '/static/app.js')).status, 200)
  // Renderer and mermaid served locally; CSP without 'unsafe-inline' or 'unsafe-eval'.
  assert.equal((await call(baseA, 'GET', '/static/render.js')).status, 200)
  const mm = await fetch(baseA + '/static/vendor/mermaid.min.js')
  assert.equal(mm.status, 200)
  assert.match(mm.headers.get('content-type')!, /^text\/javascript/)
  await mm.arrayBuffer()
  assert.match(page.text, /<script src="\/static\/render\.js" defer><\/script>/)
  assert.ok(!/unsafe-/.test(page.headers.get('content-security-policy')!))
  assert.match(page.headers.get('content-security-policy')!, /script-src 'self';/)
  assert.equal((await call(baseA, 'GET', '/static/vendor/..%2Fapp.js')).status, 404)
  assert.equal((await call(baseA, 'GET', '/static/vendor/README.md')).status, 404)
  for (const p of ['/static/../package.json', '/static/..%2Fpackage.json', '/static/%2e%2e/src/core/server.ts', '/settings.json']) {
    assert.equal((await call(baseA, 'GET', p)).status, 404, p)
  }
  const api = await call(baseA, 'GET', '/api/me', tokA1)
  assert.equal(api.headers.get('cache-control'), 'no-store')
})

test('/healthz: 200 without auth, only ok and bot name, no limit and not logged', async () => {
  for (let i = 0; i < 40; i++) {
    const r = await call(baseA, 'GET', '/healthz')
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { ok: true, bot: 'BotA' })
    assert.equal(r.headers.get('cache-control'), 'no-store')
  }
  assert.equal((await fetch(baseA + '/healthz', { method: 'HEAD' })).status, 200)
  const rb = await call(baseB, 'GET', '/healthz')
  assert.deepEqual(rb.json, { ok: true, bot: 'BotB' })
  // An invalid token with it changes nothing (not an auth route).
  assert.equal((await call(baseA, 'GET', '/healthz', 'x'.repeat(43))).status, 200)
  assert.equal((await call(baseA, 'POST', '/healthz')).status, 404)
})

test('JSONL log: metadata only, no token or text', async () => {
  await new Promise((r) => setTimeout(r, 100))
  const log = fs.readFileSync(paths(a.deps.dataDir).log, 'utf8')
  const lines = log.trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(lines.length > 10)
  for (const k of ['t', 'ip', 'userId', 'method', 'path', 'status', 'ms']) assert.ok(k in lines[0], k)
  assert.ok(!log.includes(tokA1))
  assert.ok(!log.includes('reply only'))
  assert.ok(!log.includes('hello world'))
  assert.ok(!lines.some((l) => l.path === '/healthz' && l.method === 'GET'))
  // Logs separated per bot.
  const logB = fs.readFileSync(paths(b.deps.dataDir).log, 'utf8')
  for (const u of a.users.list()) assert.ok(!logB.includes(u.id))
})
