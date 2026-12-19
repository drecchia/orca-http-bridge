import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { normalizeBot } from '../src/core/config.ts'
import { BotServer, paths } from '../src/core/server.ts'
import { FakeOrca, freePort, tmpDir, waitFor } from './helpers.ts'

let orca: FakeOrca
let a: BotServer // bot A
let b: BotServer // bot B, outra porta e outra pasta
let baseA = ''
let baseB = ''
let tokA1 = ''
let tokA2 = ''
let tokB = ''
let audioKey: string | null = 'chave-teste'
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
  const res = await fetch(base + p, { method, headers: h, body: payload })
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
      res.end(fakeAudioStatus === 200 ? JSON.stringify({ text: ' olá mundo ' }) : JSON.stringify({ error: { message: 'falhou chave-teste' } }))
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

test('sem token ou token inválido: 401', async () => {
  assert.equal((await call(baseA, 'GET', '/api/me')).status, 401)
  assert.equal((await call(baseA, 'GET', '/api/me', 'x'.repeat(43))).status, 401)
})

test('token do bot A não funciona no bot B (e vice-versa)', async () => {
  assert.equal((await call(baseA, 'GET', '/api/me', tokA1)).status, 200)
  assert.equal((await call(baseB, 'GET', '/api/me', tokA1)).status, 401)
  assert.equal((await call(baseA, 'GET', '/api/me', tokB)).status, 401)
  assert.equal((await call(baseB, 'GET', '/api/me', tokB)).json.name, 'Carla')
})

test('cria conversa, bot responde, histórico guardado; usuário B não vê a conversa de A', async () => {
  const r = await call(baseA, 'POST', '/api/conversations', tokA1, { text: 'responda só: ok' })
  assert.equal(r.status, 201)
  const id = r.json.conversation.id
  const d = await replyOf(baseA, tokA1, id)
  assert.equal(d.messages[1].role, 'assistant')
  assert.equal(d.messages[1].text, 'eco: responda só: ok')
  assert.equal(d.title, 'responda só: ok')
  // A 1ª mensagem vai no corpo da criação, com as instruções.
  assert.match(orca.sent.at(-1)!, /NÃO use `orca orchestration reply`/)
  assert.match(orca.chats.at(-1)!.title, new RegExp(`hb-${id}`))

  // Segunda mensagem no mesmo chat do Orca.
  const chatsBefore = orca.chats.length
  const m = await call(baseA, 'POST', `/api/conversations/${id}/messages`, tokA1, { text: 'de novo' })
  assert.equal(m.status, 202)
  const d2 = await waitFor(async () => {
    const x = (await call(baseA, 'GET', `/api/conversations/${id}`, tokA1)).json
    return x.messages.length === 4 ? x : null
  })
  assert.equal(d2.messages[3].text, 'eco: de novo')
  assert.equal(orca.chats.length, chatsBefore)

  // Isolamento: Beto (mesmo bot) não vê nem escreve na conversa da Ana.
  assert.equal((await call(baseA, 'GET', `/api/conversations/${id}`, tokA2)).status, 404)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${id}/messages`, tokA2, { text: 'oi' })).status, 404)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${id}/attachments`, tokA2, Buffer.from('x'), { 'X-Filename': 'a.txt' })).status, 404)
  assert.deepEqual((await call(baseA, 'GET', '/api/conversations', tokA2)).json.conversations, [])
  // Nem a Carla, pelo bot B.
  assert.equal((await call(baseB, 'GET', `/api/conversations/${id}`, tokB)).status, 404)
  const listA = (await call(baseA, 'GET', '/api/conversations', tokA1)).json.conversations
  assert.ok(listA.some((c: any) => c.id === id))
})

test('mensagem extra do bot depois do turno (ex.: subagente) aparece na conversa', async () => {
  const tok = a.users.add('Segue').token
  const id = (await call(baseA, 'POST', '/api/conversations', tok, { text: 'abra o arquivo' })).json.conversation.id
  const d = await replyOf(baseA, tok, id)
  assert.equal(d.following, true)
  orca.chats.at(-1)!.entries.push({ kind: 'message', role: 'assistant', text: 'resultado do subagente' })
  const d2 = await waitFor(async () => {
    const x = (await call(baseA, 'GET', `/api/conversations/${id}`, tok)).json
    return x.messages.length === 3 ? x : null
  })
  assert.equal(d2.messages[2].text, 'resultado do subagente')
})

test('limite de tamanho da mensagem: 413', async () => {
  const r = await call(baseA, 'POST', '/api/conversations', tokA2, {})
  const res = await call(baseA, 'POST', `/api/conversations/${r.json.conversation.id}/messages`, tokA2, { text: 'x'.repeat(51) })
  assert.equal(res.status, 413)
  const big = await call(baseA, 'POST', `/api/conversations/${r.json.conversation.id}/messages`, tokA2, { text: 'y'.repeat(300 * 1024) })
  assert.equal(big.status, 413)
})

test('limite por pessoa: 429 depois de N mensagens por minuto; 409 enquanto o bot responde', async () => {
  const tok = a.users.add('Rápido').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  orca.delayMs = 300
  const first = await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'um' })
  assert.equal(first.status, 202)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'dois' })).status, 409)
  await replyOf(baseA, tok, c)
  orca.delayMs = 0
  const statuses: number[] = []
  for (let i = 0; i < 4; i++) {
    statuses.push((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: `m${i}` })).status)
    await waitFor(async () => !(await call(baseA, 'GET', `/api/conversations/${c}`, tok)).json.pending)
  }
  assert.deepEqual(statuses, [202, 202, 202, 429])
})

test('anexos: arquivo salvo na pasta do bot e caminho citado; tipos e imagens validados', async () => {
  const tok = a.users.add('Anexa').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  const up = await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('primeira linha\nsegunda'), {
    'X-Filename': encodeURIComponent('../../notas ção.txt'), 'Content-Type': 'text/plain'
  })
  assert.equal(up.status, 201)
  assert.equal(up.json.attachment.name, '../../notas ção.txt')
  assert.ok(!('path' in up.json.attachment))
  // Tipo proibido, imagem falsa, arquivos desligados no bot B.
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('MZ'), { 'X-Filename': 'x.exe' })).status, 415)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('nao sou png'), { 'X-Filename': 'x.png', 'Content-Type': 'image/png' })).status, 415)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])
  const img = await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, png, { 'X-Filename': 'foto.png', 'Content-Type': 'image/png' })
  assert.equal(img.status, 201)
  const cb = (await call(baseB, 'POST', '/api/conversations', tokB, {})).json.conversation.id
  assert.equal((await call(baseB, 'POST', `/api/conversations/${cb}/attachments`, tokB, Buffer.from('a'), { 'X-Filename': 'a.txt' })).status, 415)

  const send = await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: '', attachmentIds: [up.json.attachment.id, img.json.attachment.id] })
  assert.equal(send.status, 202)
  await replyOf(baseA, tok, c)
  const body = orca.sent.at(-1)!
  const root = path.join(paths(a.deps.dataDir).attachments)
  const fileLine = body.split('\n').find((l) => l.includes('notas'))!
  const filePath = fileLine.slice(2, fileLine.lastIndexOf(' ('))
  assert.ok(filePath.startsWith(root + path.sep), filePath)
  assert.match(path.basename(filePath), /^\d+-[0-9a-f]{8}-notas___o\.txt$/)
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'primeira linha\nsegunda')
  assert.match(body, /Imagens anexadas salvas localmente/)
  assert.match(body, /Por favor, abra o\(s\) anexo\(s\) acima e responda\./)
  // Um anexo não pode ser usado duas vezes.
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'x', attachmentIds: [up.json.attachment.id] })).status, 400)
})

test('áudio: transcrição via endpoint falso, texto com prefixo; falhas não mandam nada ao bot', async () => {
  const tok = a.users.add('Voz').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  fakeAudioHits = []
  const r = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('webm-bytes'), { 'Content-Type': 'audio/webm' })
  assert.equal(r.status, 202, r.text)
  await replyOf(baseA, tok, c)
  assert.equal(fakeAudioHits.length, 1)
  assert.equal(fakeAudioHits[0].auth, 'Bearer chave-teste')
  assert.match(fakeAudioHits[0].body, /name="model"\r\n\r\nopenai\/whisper-large-v3\r\n/)
  assert.match(fakeAudioHits[0].body, /name="response_format"\r\n\r\njson\r\n/)
  assert.match(fakeAudioHits[0].body, /name="file"; filename="voz\.webm"\r\nContent-Type: audio\/webm\r\n\r\nwebm-bytes/)
  assert.match(orca.sent.at(-1)!, /\n\[Mensagem de voz, transcrita\] olá mundo$/)

  const sentBefore = orca.sent.length
  fakeAudioStatus = 500
  const fail = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'audio/webm' })
  assert.equal(fail.status, 502)
  assert.ok(!fail.text.includes('chave-teste'))
  fakeAudioStatus = 200
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.alloc(2000), { 'Content-Type': 'audio/webm' })).status, 413)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'text/plain' })).status, 415)
  audioKey = null
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'audio/webm' })).status, 503)
  audioKey = 'chave-teste'
  const cb = (await call(baseB, 'POST', '/api/conversations', tokB, {})).json.conversation.id
  assert.equal((await call(baseB, 'POST', `/api/conversations/${cb}/audio`, tokB, Buffer.from('x'), { 'Content-Type': 'audio/webm' })).status, 400)
  assert.equal(orca.sent.length, sentBefore)
})

test('link revogado deixa de funcionar na hora', async () => {
  const { user, token } = a.users.add('Temp')
  assert.equal((await call(baseA, 'GET', '/api/me', token)).status, 200)
  a.users.revoke(user.id)
  assert.equal((await call(baseA, 'GET', '/api/me', token)).status, 401)
  // users.json guarda só o hash.
  const raw = fs.readFileSync(paths(a.deps.dataDir).users, 'utf8')
  assert.ok(!raw.includes(token))
})

test('página, cabeçalhos de segurança, sem path traversal', async () => {
  const page = await call(baseA, 'GET', '/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/)
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  assert.equal((await call(baseA, 'GET', '/static/app.js')).status, 200)
  for (const p of ['/static/../package.json', '/static/..%2Fpackage.json', '/static/%2e%2e/src/core/server.ts', '/settings.json']) {
    assert.equal((await call(baseA, 'GET', p)).status, 404, p)
  }
  const api = await call(baseA, 'GET', '/api/me', tokA1)
  assert.equal(api.headers.get('cache-control'), 'no-store')
})

test('log JSONL: metadados só, sem token nem texto', async () => {
  await new Promise((r) => setTimeout(r, 100))
  const log = fs.readFileSync(paths(a.deps.dataDir).log, 'utf8')
  const lines = log.trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(lines.length > 10)
  for (const k of ['t', 'ip', 'userId', 'method', 'path', 'status', 'ms']) assert.ok(k in lines[0], k)
  assert.ok(!log.includes(tokA1))
  assert.ok(!log.includes('responda só'))
  assert.ok(!log.includes('olá mundo'))
  // Logs separados por bot.
  const logB = fs.readFileSync(paths(b.deps.dataDir).log, 'utf8')
  for (const u of a.users.list()) assert.ok(!logB.includes(u.id))
})
