// Página de chat. Sem framework. Texto do bot é sempre inserido como texto (textContent), nunca como HTML.
'use strict'

const $ = (id) => document.getElementById(id)
const state = { token: '', me: null, convs: [], current: null, detail: null, chips: [], pollTimer: null, lateTries: 0, recorder: null, sending: false }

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
  if (!res.ok) throw new Error(data.error || `Erro ${res.status}`)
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
  if (attachments && attachments.length) {
    const a = document.createElement('div')
    a.className = 'atts'
    a.textContent = '📎 ' + attachments.map((x) => x.name).join(', ')
    div.appendChild(a)
  }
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
  updateComposer()
}

function schedulePoll() {
  clearTimeout(state.pollTimer)
  const d = state.detail
  if (!d) return
  if (d.pending) state.pollTimer = setTimeout(refreshCurrent, 2000)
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
    const changed = !before || before.messages.length !== d.messages.length || before.pending !== d.pending || before.botWorking !== d.botWorking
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
  state.current = data.conversation.id
  state.detail = data.conversation
  await loadList()
  return state.current
}

// --- Envio ---
function updateComposer() {
  const busy = !!(state.detail && state.detail.pending) || state.sending
  const len = $('input').value.length
  const max = state.me ? state.me.limits.maxMessageChars : 4000
  $('counter').textContent = len > max * 0.8 ? `${len}/${max}` : ''
  $('send').disabled = busy || len > max || (!$('input').value.trim() && state.chips.length === 0)
  $('mic').disabled = busy && !state.recorder
  $('attach').disabled = busy
}

async function send(ev) {
  ev.preventDefault()
  const text = $('input').value
  if ($('send').disabled) return
  state.sending = true
  updateComposer()
  try {
    const id = await ensureConversation()
    await api('POST', `/api/conversations/${encodeURIComponent(id)}/messages`, { text, attachmentIds: state.chips.map((c) => c.id) })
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
    s.textContent = (c.kind === 'image' ? '🖼 ' : '📄 ') + c.name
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
  const type = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : ''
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
    if (blob.size > state.me.audio.maxBytes) return showError('Áudio grande demais.')
    if (blob.size === 0) return
    state.sending = true
    updateComposer()
    $('thinking').hidden = false
    try {
      const id = await ensureConversation()
      await api('POST', `/api/conversations/${encodeURIComponent(id)}/audio`, blob, { 'Content-Type': blob.type || 'audio/webm' })
      state.lateTries = 0
      showError('')
      await loadList()
      state.forceScroll = true
      await refreshCurrent()
    } catch (e) {
      showError(e.message)
      $('thinking').hidden = true
    } finally {
      state.sending = false
      updateComposer()
    }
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
  $('mic').hidden = !(state.me.audio.enabled && window.MediaRecorder && navigator.mediaDevices)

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
  $('mic').addEventListener('click', toggleMic)
  $('toggle-sidebar').addEventListener('click', () => $('sidebar').classList.toggle('open'))

  await loadList()
  if (state.convs.length) await openConversation(state.convs[0].id)
  else renderMessages()
}

main()
