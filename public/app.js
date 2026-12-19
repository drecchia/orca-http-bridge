// Página de chat. Sem framework. Texto do bot é sempre inserido como texto (textContent), nunca como HTML.
'use strict'

const $ = (id) => document.getElementById(id)
const state = { token: '', me: null, convs: [], current: null, detail: null, chips: [], pollTimer: null, lateTries: 0, recorder: null, sending: false, editing: null, blobs: new Map() }

function readToken() {
  const m = /(?:^#|&)t=([A-Za-z0-9_-]{20,200})/.exec(location.hash)
  if (m) {
    sessionStorage.setItem('hb-token', m[1])
    return m[1]
  }
  return sessionStorage.getItem('hb-token') || ''
}

async function api(method, path, body, extraHeaders) {
  const headers = Object.assign({ Authorization: `Bearer ${state.token}` }, extraHeaders || {})
  let payload
  if (body instanceof Blob || body instanceof ArrayBuffer) payload = body
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(path, { method, headers, body: payload, cache: 'no-store', credentials: 'omit' })
  let data = {}
  try { data = await res.json() } catch {}
  if (res.status === 401) {
    showDenied()
    throw new Error(data.error || 'Acesso negado.')
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Erro ${res.status}`), { status: res.status })
  return data
}

function showDenied() {
  $('app').hidden = true
  $('denied').hidden = false
}

function showError(msg) {
  const el = $('error')
  el.textContent = msg || ''
  el.hidden = !msg
}

// --- Markdown básico, montado com nós DOM (sem innerHTML) ---
function inline(parent, text) {
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let last = 0
  let m
  while ((m = re.exec(text))) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)))
    const tok = m[0]
    const el = document.createElement(tok.startsWith('`') ? 'code' : 'strong')
    el.textContent = tok.startsWith('`') ? tok.slice(1, -1) : tok.slice(2, -2)
    parent.appendChild(el)
    last = m.index + tok.length
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
}

function renderRich(text) {
  const frag = document.createDocumentFragment()
  const parts = String(text).split(/```[^\n]*\n?/)
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const pre = document.createElement('pre')
      const code = document.createElement('code')
      code.textContent = part.replace(/\n$/, '')
      pre.appendChild(code)
      frag.appendChild(pre)
      return
    }
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue
      const p = document.createElement('p')
      para.split('\n').forEach((line, j) => {
        if (j > 0) p.appendChild(document.createElement('br'))
        inline(p, line)
      })
      frag.appendChild(p)
    }
  })
  return frag
}

// --- Conversas ---
function convButton(c) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'conv-item' + (state.current === c.id ? ' active' : '')
  b.textContent = c.title || 'Nova conversa'
  b.title = c.title || ''
  if (c.pending) {
    const s = document.createElement('span')
    s.className = 'busy'
    s.textContent = '•'
    b.appendChild(s)
  }
  b.addEventListener('click', () => {
    $('sidebar').classList.remove('open')
    openConversation(c.id)
  })
  return b
}

function renderList() {
  const active = state.convs.filter((c) => !c.archived)
  const archived = state.convs.filter((c) => c.archived)
  $('conv-list').replaceChildren(...active.map(convButton))
  $('archived-list').replaceChildren(...archived.map(convButton))
  $('archived').hidden = archived.length === 0
}

async function loadList() {
  const data = await api('GET', '/api/conversations')
  state.convs = data.conversations
  renderList()
}

// --- Imagens anexadas: baixadas com o token (cabeçalho) e mostradas por blob: URL, nunca com o token na URL ---
function imageUrl(id) {
  if (!state.blobs.has(id)) {
    const p = fetch(`/api/conversations/${encodeURIComponent(state.current)}/attachments/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store', credentials: 'omit'
    })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error('imagem'))))
      .then((b) => (/^image\/(png|jpeg|gif|webp)$/.test(b.type) ? URL.createObjectURL(b) : Promise.reject(new Error('tipo'))))
    p.catch(() => state.blobs.delete(id))
    state.blobs.set(id, p)
  }
  return state.blobs.get(id)
}

// Ao trocar de conversa: solta as imagens da anterior.
function clearBlobs() {
  for (const p of state.blobs.values()) p.then((u) => URL.revokeObjectURL(u), () => {})
  state.blobs.clear()
  closeViewer()
}

function fileTag(att) {
  const s = document.createElement('span')
  s.className = 'att-file'
  s.textContent = '📄 ' + att.name
  s.title = att.name
  return s
}

// Miniatura (imagem) ou ícone + nome (outros arquivos). Mensagens antigas não têm id: só o nome.
function attEl(att) {
  if (att.kind !== 'image' || !att.id) return fileTag(att)
  const img = document.createElement('img')
  img.className = 'thumb'
  img.alt = att.name
  img.title = att.name
  img.tabIndex = 0
  imageUrl(att.id).then((u) => { img.src = u }, () => img.replaceWith(fileTag(att)))
  const open = () => openViewer(att)
  img.addEventListener('click', open)
  img.addEventListener('keydown', (e) => { if (e.key === 'Enter') open() })
  return img
}

function attRow(attachments) {
  const row = document.createElement('div')
  row.className = 'atts'
  for (const a of attachments) row.appendChild(attEl(a))
  return row
}

function openViewer(att) {
  imageUrl(att.id).then((u) => {
    const img = $('viewer-img')
    img.src = u
    img.alt = att.name
    $('viewer').hidden = false
    $('viewer-close').focus()
  }, () => {})
}

function closeViewer() {
  $('viewer').hidden = true
  $('viewer-img').removeAttribute('src')
}

function msgEl(role, text, attachments) {
  const div = document.createElement('div')
  div.className = `msg ${role}`
  if (role === 'assistant') div.appendChild(renderRich(text))
  else {
    // Texto do usuário e erros: texto puro, quebras de linha preservadas.
    String(text).split('\n').forEach((line, i) => {
      if (i > 0) div.appendChild(document.createElement('br'))
      div.appendChild(document.createTextNode(line))
    })
  }
  if (attachments && attachments.length) div.appendChild(attRow(attachments))
  return div
}

function renderMessages() {
  const box = $('messages')
  const d = state.detail
  const nodes = []
  if (!d || d.messages.length === 0) {
    nodes.push(msgEl('welcome', (state.me && state.me.bot.welcome) || 'Olá!'))
  }
  if (d) for (const m of d.messages) nodes.push(msgEl(m.role, m.text, m.attachments))
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80
  box.replaceChildren(...nodes)
  if (atBottom || state.forceScroll) box.scrollTop = box.scrollHeight
  state.forceScroll = false
  $('conv-title').textContent = d ? d.title : ''
  $('thinking').hidden = !(d && (d.pending || d.botWorking))
  renderQueue()
  updateComposer()
}

// --- Fila: o que a pessoa mandou enquanto o bot respondia. Fica no servidor e sai sozinha, em ordem. ---
const queueOf = () => (state.detail && state.detail.queue) || []
const qPath = (itemId) => `/api/conversations/${encodeURIComponent(state.current)}/queue${itemId ? '/' + encodeURIComponent(itemId) : ''}`

async function queueAction(method, itemId, body) {
  try {
    const data = await api(method, qPath(itemId), body)
    if (state.detail && data.queue) state.detail.queue = data.queue
    showError('')
  } catch (e) {
    showError(e.message)
  }
  state.editing = null
  renderQueue()
  refreshCurrent()
}

function iconBtn(label, text, onClick, disabled) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'btn ghost small'
  b.textContent = text
  b.title = label
  b.setAttribute('aria-label', label)
  b.disabled = !!disabled
  b.addEventListener('click', onClick)
  return b
}

function queueItemEl(q, i, list) {
  const li = document.createElement('li')
  li.className = 'queue-item' + (q.state === 'error' ? ' failed' : q.warning ? ' warn' : '')
  if (state.editing === q.id) {
    const ta = document.createElement('textarea')
    ta.className = 'queue-edit'
    ta.rows = 3
    ta.value = q.text
    ta.maxLength = q.voice ? 20000 : state.me.limits.maxMessageChars
    li.appendChild(ta)
    const row = document.createElement('div')
    row.className = 'queue-actions'
    const save = document.createElement('button')
    save.type = 'button'
    save.className = 'btn primary small'
    save.textContent = 'Salvar'
    save.addEventListener('click', () => queueAction('PATCH', q.id, { text: ta.value }))
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'btn small'
    cancel.textContent = 'Cancelar'
    cancel.addEventListener('click', () => { state.editing = null; renderQueue() })
    row.append(save, cancel)
    li.appendChild(row)
    setTimeout(() => ta.focus(), 0)
    return li
  }
  const body = document.createElement('div')
  body.className = 'queue-body'
  const t = document.createElement('div')
  t.className = 'queue-text'
  t.textContent = q.text || '(só anexos)'
  t.title = q.text
  body.appendChild(t)
  if (q.attachments.length) body.appendChild(attRow(q.attachments))
  const note = q.state === 'error' ? q.error : q.warning
  if (note) {
    const n = document.createElement('div')
    n.className = 'queue-note'
    n.textContent = (q.state === 'error' ? '⚠ ' : '⏳ ') + note
    body.appendChild(n)
  }
  li.appendChild(body)
  const actions = document.createElement('div')
  actions.className = 'queue-actions'
  actions.append(
    iconBtn('Subir', '↑', () => queueAction('PATCH', q.id, { move: 'up' }), i === 0),
    iconBtn('Descer', '↓', () => queueAction('PATCH', q.id, { move: 'down' }), i === list.length - 1),
    iconBtn('Editar', '✎', () => { state.editing = q.id; renderQueue(true) }),
    iconBtn('Apagar', '✕', () => queueAction('DELETE', q.id))
  )
  li.appendChild(actions)
  return li
}

function renderQueue(force) {
  const list = queueOf()
  // Enquanto a pessoa edita um item, a consulta periódica não redesenha a fila (não perde o texto).
  if (!force && state.editing && list.some((q) => q.id === state.editing) && !$('queue').hidden) return
  if (state.editing && !list.some((q) => q.id === state.editing)) state.editing = null
  const max = (state.me && state.me.limits.maxQueue) || 20
  $('queue').hidden = list.length === 0
  $('queue-count').textContent = `Na fila: ${list.length}/${max} · saem sozinhas, em ordem, quando o bot terminar`
  $('queue-list').replaceChildren(...list.map(queueItemEl))
}

function schedulePoll() {
  clearTimeout(state.pollTimer)
  const d = state.detail
  if (!d) return
  if (d.pending || (d.queue && d.queue.some((q) => q.state === 'queued'))) state.pollTimer = setTimeout(refreshCurrent, 2000)
  // Depois do turno o bot pode mandar mais (ex.: um subagente terminou): seguimos olhando por um tempo.
  else if (d.following && state.lateTries < 240) {
    state.lateTries++
    state.pollTimer = setTimeout(refreshCurrent, d.botWorking ? 3000 : 5000)
  }
}

async function refreshCurrent() {
  const id = state.current
  if (!id) return
  try {
    const before = state.detail
    const d = await api('GET', `/api/conversations/${encodeURIComponent(id)}`)
    if (state.current !== id) return
    const changed = !before || before.messages.length !== d.messages.length || before.pending !== d.pending || before.botWorking !== d.botWorking ||
      JSON.stringify(before.queue) !== JSON.stringify(d.queue)
    state.detail = d
    if (changed) {
      state.forceScroll = true
      renderMessages()
      if (before && before.pending !== d.pending) loadList().catch(() => {})
    }
    showError('')
  } catch (e) {
    showError(e.message)
  }
  schedulePoll()
}

async function openConversation(id) {
  if (state.current !== id) clearBlobs()
  state.editing = null
  state.current = id
  state.detail = null
  state.lateTries = 0
  state.chips = []
  renderChips()
  renderList()
  state.forceScroll = true
  await refreshCurrent()
  if (state.detail) state.chips = state.detail.pendingAttachments || []
  renderChips()
  $('input').focus()
}

async function newConversation() {
  $('sidebar').classList.remove('open') // no celular o menu cobre a conversa
  try {
    const data = await api('POST', '/api/conversations', {})
    await loadList()
    await openConversation(data.conversation.id)
  } catch (e) {
    showError(e.message)
  }
}

async function ensureConversation() {
  if (state.current) return state.current
  const data = await api('POST', '/api/conversations', {})
  clearBlobs()
  state.current = data.conversation.id
  state.detail = data.conversation
  await loadList()
  return state.current
}

// --- Envio ---
// Com o bot ocupado, o que a pessoa manda vai para a fila (não trava mais o envio).
function updateComposer() {
  const len = $('input').value.length
  const max = state.me ? state.me.limits.maxMessageChars : 4000
  const full = queueOf().length >= ((state.me && state.me.limits.maxQueue) || 20)
  const botBusy = !!(state.detail && (state.detail.pending || queueOf().some((q) => q.state === 'queued')))
  $('counter').textContent = len > max * 0.8 ? `${len}/${max}` : ''
  $('send').disabled = state.sending || len > max || (!$('input').value.trim() && state.chips.length === 0) || (botBusy && full)
  $('send').textContent = botBusy ? 'Pôr na fila' : 'Enviar'
  $('mic').disabled = (state.sending || (botBusy && full)) && !state.recorder
  $('attach').disabled = state.sending
}

async function send(ev) {
  ev.preventDefault()
  const text = $('input').value
  if ($('send').disabled) return
  state.sending = true
  updateComposer()
  try {
    const id = await ensureConversation()
    const payload = { text, attachmentIds: state.chips.map((c) => c.id) }
    const d = state.detail
    const toQueue = !!(d && (d.pending || (d.queue || []).some((q) => q.state === 'queued')))
    if (toQueue) await api('POST', `/api/conversations/${encodeURIComponent(id)}/queue`, payload)
    else {
      try {
        await api('POST', `/api/conversations/${encodeURIComponent(id)}/messages`, payload)
      } catch (e) {
        // O bot começou a responder neste meio tempo: vai para a fila.
        if (e.status !== 409) throw e
        await api('POST', `/api/conversations/${encodeURIComponent(id)}/queue`, payload)
      }
    }
    state.lateTries = 0
    $('input').value = ''
    autoGrow()
    state.chips = []
    renderChips()
    showError('')
    await loadList()
    state.forceScroll = true
    await refreshCurrent()
  } catch (e) {
    showError(e.message)
  } finally {
    state.sending = false
    updateComposer()
  }
}

function renderChips() {
  const box = $('chips')
  box.replaceChildren(...state.chips.map((c) => {
    const s = document.createElement('span')
    s.className = 'chip'
    if (c.kind === 'image') {
      s.appendChild(attEl(c))
      s.appendChild(document.createTextNode(c.name))
    } else s.textContent = '📄 ' + c.name
    return s
  }))
  updateComposer()
}

async function uploadFiles(files) {
  try {
    const id = await ensureConversation()
    for (const f of files) {
      const kind = state.me.images.types.includes(ext(f.name)) ? state.me.images : state.me.files
      if (f.size > kind.maxBytes) throw new Error(`${f.name}: arquivo grande demais (máx. ${Math.round(kind.maxBytes / 1048576)} MB).`)
      const data = await api('POST', `/api/conversations/${encodeURIComponent(id)}/attachments`, f, {
        'Content-Type': f.type || 'application/octet-stream',
        'X-Filename': encodeURIComponent(f.name)
      })
      state.chips.push(data.attachment)
      renderChips()
    }
    showError('')
  } catch (e) {
    showError(e.message)
  }
}

function ext(name) {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name)
  return m ? m[1].toLowerCase() : ''
}

// --- Áudio ---
// Gravar ao vivo precisa de contexto seguro (HTTPS ou localhost). Sem isso (ex.: http://100.x),
// o botão abre o seletor de arquivo de áudio: no celular dá para gravar no app do sistema ou escolher um arquivo.
function canRecord() {
  return !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder)
}

function onMic() {
  if (state.recorder || canRecord()) toggleMic()
  else $('audio-input').click()
}

async function sendAudio(blob, type, name) {
  if (blob.size === 0) return
  if (blob.size > state.me.audio.maxBytes) return showError(`Áudio grande demais (máx. ${Math.round(state.me.audio.maxBytes / 1048576)} MB).`)
  state.sending = true
  updateComposer()
  $('thinking').hidden = false
  try {
    const id = await ensureConversation()
    const headers = { 'Content-Type': type || 'application/octet-stream' }
    if (name) headers['X-Filename'] = encodeURIComponent(name)
    await api('POST', `/api/conversations/${encodeURIComponent(id)}/audio`, blob, headers)
    state.lateTries = 0
    showError('')
    await loadList()
    state.forceScroll = true
    await refreshCurrent()
  } catch (e) {
    showError(e.message)
    $('thinking').hidden = !(state.detail && state.detail.pending)
  } finally {
    state.sending = false
    updateComposer()
  }
}

async function toggleMic() {
  if (state.recorder) {
    state.recorder.stop()
    return
  }
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch {
    showError('Não consegui usar o microfone.')
    return
  }
  // Chrome/Firefox: webm; Safari: mp4 (o servidor aceita os dois).
  const type = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : ''
  const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined)
  const chunks = []
  const max = state.me.audio.maxSeconds
  const started = Date.now()
  state.recorder = rec
  const btn = $('mic')
  btn.classList.add('recording')
  const tick = setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000)
    btn.textContent = `■ ${s}s/${max}s`
  }, 250)
  // Para sozinho no tempo máximo.
  const stopTimer = setTimeout(() => { if (rec.state !== 'inactive') rec.stop() }, max * 1000)
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
  rec.onstop = async () => {
    clearInterval(tick)
    clearTimeout(stopTimer)
    stream.getTracks().forEach((t) => t.stop())
    state.recorder = null
    btn.classList.remove('recording')
    btn.textContent = '🎤'
    const blob = new Blob(chunks, { type: (rec.mimeType || 'audio/webm').split(';')[0] })
    await sendAudio(blob, blob.type || 'audio/webm')
  }
  rec.start()
  updateComposer()
}

function autoGrow() {
  const t = $('input')
  t.style.height = 'auto'
  t.style.height = Math.min(t.scrollHeight, 200) + 'px'
}

async function main() {
  state.token = readToken()
  if (!state.token) return showDenied()
  try {
    state.me = await api('GET', '/api/me')
  } catch {
    return showDenied()
  }
  $('app').hidden = false
  document.title = state.me.bot.displayName
  $('bot-name').textContent = state.me.bot.displayName
  $('me').textContent = `Conectado como ${state.me.name}`
  $('input').maxLength = state.me.limits.maxMessageChars
  $('attach').hidden = !(state.me.images.enabled || state.me.files.enabled)
  const accept = [...(state.me.images.enabled ? state.me.images.types : []), ...(state.me.files.enabled ? state.me.files.types : [])]
  $('file-input').accept = accept.map((t) => '.' + t).join(',')
  // Voz ligada (com chave) = botão sempre visível; grava ao vivo ou abre o seletor de arquivo.
  $('mic').hidden = !state.me.audio.enabled
  $('mic').title = canRecord() ? 'Gravar mensagem de voz' : 'Enviar áudio (gravar no celular ou escolher arquivo)'

  $('new-conv').addEventListener('click', newConversation)
  $('composer').addEventListener('submit', send)
  $('input').addEventListener('input', () => { autoGrow(); updateComposer() })
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) send(e)
  })
  $('attach').addEventListener('click', () => $('file-input').click())
  $('file-input').addEventListener('change', (e) => {
    const files = [...e.target.files]
    e.target.value = ''
    if (files.length) uploadFiles(files)
  })
  $('mic').addEventListener('click', onMic)
  $('audio-input').addEventListener('change', (e) => {
    const f = e.target.files[0]
    e.target.value = ''
    if (f) sendAudio(f, f.type, f.name)
  })
  $('viewer').addEventListener('click', (e) => { if (e.target === $('viewer') || e.target === $('viewer-close')) closeViewer() })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('viewer').hidden) closeViewer() })
  $('toggle-sidebar').addEventListener('click', () => $('sidebar').classList.toggle('open'))

  await loadList()
  if (state.convs.length) await openConversation(state.convs[0].id)
  else renderMessages()
}

main()
