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

test('áudio de arquivo (celular): extensão do nome vai para o provedor; 3GP/AMR recusado; limite de tamanho', async () => {
  const tok = a.users.add('Celular').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  fakeAudioHits = []
  const r = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('m4a-bytes'), {
    'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent('Gravação 1.m4a')
  })
  assert.equal(r.status, 202, r.text)
  await replyOf(baseA, tok, c)
  assert.match(fakeAudioHits[0].body, /name="file"; filename="voz\.m4a"\r\nContent-Type: audio\/mp4\r\n\r\nm4a-bytes/)
  // Safari grava em audio/mp4 sem nome.
  const s2 = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('mp4'), { 'Content-Type': 'audio/mp4' })
  assert.equal(s2.status, 202, s2.text)
  assert.match(fakeAudioHits[1].body, /filename="voz\.m4a"/)
  const bad = await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.from('x'), { 'Content-Type': 'audio/3gpp', 'X-Filename': 'rec.3gp' })
  assert.equal(bad.status, 415)
  assert.match(bad.json.error, /3GP\/AMR/)
  assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/audio`, tok, Buffer.alloc(2000), { 'X-Filename': 'big.mp3' })).status, 413)
  assert.equal(fakeAudioHits.length, 2)
})

async function detailOf(base: string, token: string, id: string) {
  return (await call(base, 'GET', `/api/conversations/${id}`, token)).json
}

test('fila: enfileira enquanto o bot responde, edita, apaga, reordena e sai em ordem depois do turno', async () => {
  const tok = a.users.add('Fila').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  orca.delayMs = 400
  try {
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'um' })).status, 202)
    const q = async (text: string) => {
      const r = await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text })
      assert.equal(r.status, 201, r.text)
      assert.equal(r.json.queued, true)
      return r.json.itemId as string
    }
    const dois = await q('dois')
    const tres = await q('tres')
    const quatro = await q('quatro')
    let d = await detailOf(baseA, tok, c)
    assert.deepEqual(d.queue.map((x: any) => [x.text, x.state]), [['dois', 'queued'], ['tres', 'queued'], ['quatro', 'queued']])
    assert.equal(d.maxQueue, 20)

    // Dono: só a dona da conversa vê e mexe na fila.
    assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/queue`, tokA2)).status, 404)
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tokA2, { text: 'intruso' })).status, 404)
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${tres}`, tokA2, { text: 'x' })).status, 404)
    assert.equal((await call(baseA, 'DELETE', `/api/conversations/${c}/queue/${tres}`, tokA2)).status, 404)
    assert.equal((await call(baseB, 'GET', `/api/conversations/${c}/queue`, tokB)).status, 404)

    // Editar, limite de tamanho, item inexistente, reordenar, apagar.
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${tres}`, tok, { text: 'tres editado' })).status, 200)
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${tres}`, tok, { text: 'x'.repeat(51) })).status, 413)
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/q_naoexiste`, tok, { text: 'x' })).status, 404)
    const moved = await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${tres}`, tok, { move: 'up' })
    assert.deepEqual(moved.json.queue.map((x: any) => x.text), ['tres editado', 'dois', 'quatro'])
    assert.equal((await call(baseA, 'DELETE', `/api/conversations/${c}/queue/${quatro}`, tok)).status, 200)
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: 'z'.repeat(51) })).status, 413)
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: '  ' })).status, 400)
    void dois

    // Drena sozinho, em ordem, um por turno.
    d = await waitFor(async () => {
      const x = await detailOf(baseA, tok, c)
      return !x.pending && x.queue.length === 0 && x.messages.filter((m: any) => m.role === 'assistant').length === 3 ? x : null
    }, 8000)
    assert.deepEqual(d.messages.filter((m: any) => m.role === 'user').map((m: any) => m.text), ['um', 'tres editado', 'dois'])
    assert.deepEqual(d.messages.filter((m: any) => m.role === 'assistant').map((m: any) => m.text), ['eco: um', 'eco: tres editado', 'eco: dois'])
    assert.ok(!orca.sent.some((x) => x.endsWith('\nquatro')))
    // Item que já saiu não pode mais ser editado.
    assert.equal((await call(baseA, 'PATCH', `/api/conversations/${c}/queue/${dois}`, tok, { text: 'tarde' })).status, 404)
  } finally {
    orca.delayMs = 0
  }
})

test('fila: limite de itens, aviso de limite por minuto no item, anexos presos ao item', async () => {
  const tok = a.users.add('Cheia').token
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  orca.delayMs = 150
  try {
    // 4 mensagens por minuto: 1 direta + 3 da fila saem; a 4ª da fila fica com aviso.
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/messages`, tok, { text: 'm0' })).status, 202)
    for (const t of ['q1', 'q2', 'q3', 'q4']) assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: t })).status, 201)
    const d = await waitFor(async () => {
      const x = await detailOf(baseA, tok, c)
      return !x.pending && x.queue.length === 1 && x.queue[0].warning ? x : null
    }, 8000)
    assert.equal(d.queue[0].text, 'q4')
    assert.equal(d.queue[0].state, 'queued')
    assert.match(d.queue[0].warning, /Limite de mensagens por minuto/)
    // Enche a fila até o máximo: o próximo é recusado.
    for (let i = 1; i < 20; i++) assert.equal((await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: `f${i}` })).status, 201)
    const full = await call(baseA, 'POST', `/api/conversations/${c}/queue`, tok, { text: 'demais' })
    assert.equal(full.status, 429)
    assert.match(full.json.error, /fila desta conversa está cheia/)
  } finally {
    orca.delayMs = 0
  }

  // Anexo num item da fila: some dos pendentes, não pode ir em outra mensagem, aparece no item.
  const tok2 = a.users.add('AnexoFila').token
  const c2 = (await call(baseA, 'POST', '/api/conversations', tok2, {})).json.conversation.id
  orca.delayMs = 300
  try {
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c2}/messages`, tok2, { text: 'oi' })).status, 202)
    const up = await call(baseA, 'POST', `/api/conversations/${c2}/attachments`, tok2, Buffer.from('dados'), { 'X-Filename': 'n.txt' })
    const att = up.json.attachment.id
    const r = await call(baseA, 'POST', `/api/conversations/${c2}/queue`, tok2, { text: 'veja', attachmentIds: [att] })
    assert.equal(r.status, 201)
    assert.deepEqual(r.json.queue[0].attachments, [{ id: att, name: 'n.txt', kind: 'file' }])
    const d = await detailOf(baseA, tok2, c2)
    assert.deepEqual(d.pendingAttachments, [])
    assert.equal((await call(baseA, 'POST', `/api/conversations/${c2}/queue`, tok2, { text: 'de novo', attachmentIds: [att] })).status, 400)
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

test('fila: depois de reiniciar, itens na fila continuam e um item "sending" vira erro (nunca reenvia)', async () => {
  const dir = tmpDir('hb-restart-')
  const { user } = new UserStore(paths(dir).users).add('Volta')
  const store = new ConversationStore(paths(dir).conversations)
  const c = store.create(user.id)
  const now = new Date().toISOString()
  c.queue.push({ id: 'q_meio', text: 'estava saindo', attachmentIds: [], state: 'sending', createdAt: now })
  c.queue.push({ id: 'q_fila', text: 'ainda na fila', attachmentIds: [], state: 'queued', createdAt: now })
  store.save(c)
  const port = await freePort()
  const srv = new BotServer(normalizeBot({ id: 'botr', name: 'BotR', port }), { orca, dataDir: dir, getAudioKey: () => null, pollMs: 10 })
  await srv.start()
  try {
    const conv = srv.store.all()[0]
    await waitFor(async () => (!conv.pending && conv.messages.some((m) => m.role === 'assistant') ? true : null))
    assert.deepEqual(conv.queue.map((q) => [q.id, q.state]), [['q_meio', 'error']])
    assert.match(conv.queue[0].error!, /reiniciou/)
    assert.ok(orca.sent.some((x) => x.endsWith('\nainda na fila')))
    assert.ok(!orca.sent.some((x) => x.endsWith('\nestava saindo')))
  } finally {
    await srv.stop()
  }
})

test('guia de formato: vai na criação do chat, não se repete; conversa antiga recebe uma vez só', async () => {
  const dir = tmpDir('hb-fmt-')
  const users = new UserStore(paths(dir).users)
  const { user, token } = users.add('Formato')
  // Conversa antiga: chat já existe no Orca, sem a marca do guia.
  const store = new ConversationStore(paths(dir).conversations)
  const old = store.create(user.id)
  const port = await freePort()
  const srv = new BotServer(normalizeBot({ id: 'botf', name: 'BotF', port, limits: { messagesPerMinute: 20 } }), { orca, dataDir: dir, getAudioKey: () => null, pollMs: 10 })
  await orca.createChat('BotF', `hb-${old.id}`, 'antes')
  srv.store.all()[0].orcaChatId = orca.chats.at(-1)!.id
  await srv.start()
  const base = `http://127.0.0.1:${port}`
  const guide = /Formato da resposta: a página do usuário renderiza Markdown[\s\S]*```chart[\s\S]*```mermaid/
  const sendAndWait = async (id: string, text: string) => {
    const n = orca.sent.length
    assert.equal((await call(base, 'POST', `/api/conversations/${id}/messages`, token, { text })).status, 202)
    await waitFor(async () => (orca.sent.length > n && !srv.store.all().find((c) => c.id === id)!.pending ? true : null))
    return orca.sent.at(-1)!
  }
  try {
    // Nova conversa: o guia vai na mensagem que cria o chat; a segunda não leva.
    const created = await call(base, 'POST', '/api/conversations', token, { text: 'primeira' })
    const id = created.json.conversation.id
    await waitFor(async () => (!srv.store.all().find((c) => c.id === id)!.pending ? true : null))
    const first = orca.sent.findLast((x) => x.endsWith('\nprimeira'))!
    assert.match(first, guide)
    assert.doesNotMatch(await sendAndWait(id, 'segunda'), /Formato da resposta/)
    // Conversa antiga: guia na próxima mensagem, uma vez só, e a marca fica gravada.
    assert.match(await sendAndWait(old.id, 'velha 1'), guide)
    assert.doesNotMatch(await sendAndWait(old.id, 'velha 2'), /Formato da resposta/)
    assert.equal(JSON.parse(fs.readFileSync(path.join(paths(dir).conversations, `${old.id}.json`), 'utf8')).formatNote, 1)
    // O detalhe da conversa não expõe a marca.
    assert.ok(!('formatNote' in (await call(base, 'GET', `/api/conversations/${old.id}`, token)).json))
  } finally {
    await srv.stop()
  }
})

test('imagem anexada: só a dona da conversa baixa; tipo da lista, no-store, nosniff; caminho fora da pasta = 404', async () => {
  const { user, token: tok } = a.users.add('Foto')
  const c = (await call(baseA, 'POST', '/api/conversations', tok, {})).json.conversation.id
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('resto')])
  const img = (await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, png, { 'X-Filename': 'f.png', 'Content-Type': 'image/png' })).json.attachment
  const txt = (await call(baseA, 'POST', `/api/conversations/${c}/attachments`, tok, Buffer.from('t'), { 'X-Filename': 't.txt' })).json.attachment
  const res = await fetch(`${baseA}/api/conversations/${c}/attachments/${img.id}`, { headers: { Authorization: `Bearer ${tok}` } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/png')
  assert.equal(res.headers.get('cache-control'), 'private, no-store')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), png)
  // Outra pessoa do mesmo bot, sem token, outro bot: 404/401.
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${img.id}`, tokA2)).status, 404)
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${img.id}`)).status, 401)
  assert.equal((await call(baseB, 'GET', `/api/conversations/${c}/attachments/${img.id}`, tokB)).status, 404)
  // Arquivo que não é imagem e id inexistente: 404.
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/${txt.id}`, tok)).status, 404)
  assert.equal((await call(baseA, 'GET', `/api/conversations/${c}/attachments/a_nada`, tok)).status, 404)
  // Caminho adulterado para fora da pasta da conversa (ou SVG): 404, nada é lido.
  const conv = a.store.getOwned(c, user.id)!
  const att = conv.attachments.find((x) => x.id === img.id)!
  const original = att.path
  const outside = path.join(tmpDir('hb-fora-'), 'x.png')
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
  // Renderizador e mermaid servidos localmente; CSP sem 'unsafe-inline' nem 'unsafe-eval'.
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

test('/healthz: 200 sem auth, só ok e nome do bot, sem limite e fora do log', async () => {
  for (let i = 0; i < 40; i++) {
    const r = await call(baseA, 'GET', '/healthz')
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { ok: true, bot: 'BotA' })
    assert.equal(r.headers.get('cache-control'), 'no-store')
  }
  assert.equal((await fetch(baseA + '/healthz', { method: 'HEAD' })).status, 200)
  const rb = await call(baseB, 'GET', '/healthz')
  assert.deepEqual(rb.json, { ok: true, bot: 'BotB' })
  // Token inválido junto não muda nada (não é rota de auth).
  assert.equal((await call(baseA, 'GET', '/healthz', 'x'.repeat(43))).status, 200)
  assert.equal((await call(baseA, 'POST', '/healthz')).status, 404)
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
  assert.ok(!lines.some((l) => l.path === '/healthz' && l.method === 'GET'))
  // Logs separados por bot.
  const logB = fs.readFileSync(paths(b.deps.dataDir).log, 'utf8')
  for (const u of a.users.list()) assert.ok(!logB.includes(u.id))
})
