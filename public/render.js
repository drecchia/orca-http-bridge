// Renderiza a resposta do bot (texto não confiável) como Markdown, gráficos e diagramas.
// Seguro por construção: só createElement/createElementNS com nomes fixos, textContent/createTextNode
// e atributos fixos. Nunca innerHTML com texto do bot, nunca eval. HTML no texto aparece como texto.
// Links só http/https/mailto. Funciona no navegador (window.HBRender) e no Node (testes, com um document falso).
;(function (root) {
  'use strict'

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const MAX_CHART_POINTS = 200

  // ---------- Blocos ----------
  const RE_FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/
  const RE_HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
  const RE_HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
  const RE_QUOTE = /^ {0,3}> ?(.*)$/
  const RE_LIST = /^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/
  const RE_TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

  const indentOf = (line) => line.length - line.replace(/^ +/, '').length
  const isBlank = (line) => !line.trim()

  function splitRow(line) {
    let s = line.trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
    const cells = []
    let cur = ''
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && s[i + 1] === '|') {
        cur += '|'
        i++
      } else if (s[i] === '|') {
        cells.push(cur.trim())
        cur = ''
      } else cur += s[i]
    }
    cells.push(cur.trim())
    return cells
  }

  function isTableStart(lines, i) {
    return i + 1 < lines.length && lines[i].includes('|') && RE_TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')
  }

  function startsBlock(lines, i) {
    const l = lines[i]
    return RE_FENCE.test(l) || RE_HEADING.test(l) || RE_HR.test(l) || RE_QUOTE.test(l) || RE_LIST.test(l) || isTableStart(lines, i)
  }

  function parseBlocks(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n')
    return blocksOf(lines, 0)
  }

  function blocksOf(lines, depth) {
    const out = []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (isBlank(line)) {
        i++
        continue
      }
      let m
      if ((m = RE_FENCE.exec(line))) {
        const fence = m[1]
        const body = []
        i++
        while (i < lines.length && !(lines[i].trim().startsWith(fence[0].repeat(fence.length)) && /^ {0,3}[`~]+\s*$/.test(lines[i]))) body.push(lines[i++])
        i++ // fecha (ou fim do texto)
        out.push({ t: 'code', lang: m[2].toLowerCase().slice(0, 20), text: body.join('\n') })
        continue
      }
      if ((m = RE_HEADING.exec(line))) {
        out.push({ t: 'h', level: m[1].length, text: m[2] })
        i++
        continue
      }
      if (RE_HR.test(line)) {
        out.push({ t: 'hr' })
        i++
        continue
      }
      if (isTableStart(lines, i)) {
        const head = splitRow(lines[i])
        const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''))
        const rows = []
        i += 2
        while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) rows.push(splitRow(lines[i++]))
        out.push({ t: 'table', head, align, rows })
        continue
      }
      if (RE_QUOTE.test(line)) {
        const inner = []
        while (i < lines.length && (m = RE_QUOTE.exec(lines[i]))) {
          inner.push(m[1])
          i++
        }
        out.push({ t: 'quote', children: depth < 20 ? blocksOf(inner, depth + 1) : [{ t: 'p', text: inner.join('\n') }] })
        continue
      }
      if ((m = RE_LIST.exec(line))) {
        const base = m[1].length
        const ordered = /\d/.test(m[2])
        const list = { t: 'list', ordered, start: ordered ? parseInt(m[2], 10) : 1, items: [] }
        while (i < lines.length) {
          const lm = RE_LIST.exec(lines[i])
          if (!lm || Math.abs(lm[1].length - base) > 1 || /\d/.test(lm[2]) !== ordered) break
          const offset = lm[1].length + lm[2].length + Math.max(1, lm[3].length)
          const itemLines = [lm[4]]
          i++
          while (i < lines.length) {
            const l = lines[i]
            if (isBlank(l)) {
              let j = i
              while (j < lines.length && isBlank(lines[j])) j++
              if (j < lines.length && indentOf(lines[j]) > base) {
                while (i < j) itemLines.push(lines[i++].trim())
                continue
              }
              break
            }
            if (indentOf(l) > base) {
              itemLines.push(l.slice(Math.min(offset, indentOf(l))))
              i++
              continue
            }
            // Continuação "preguiçosa" de um parágrafo do item.
            if (!startsBlock(lines, i) && !isBlank(lines[i - 1])) {
              itemLines.push(l.trim())
              i++
              continue
            }
            break
          }
          list.items.push(depth < 20 ? blocksOf(itemLines, depth + 1) : [{ t: 'p', text: itemLines.join('\n') }])
          while (i < lines.length && isBlank(lines[i])) {
            const next = i + 1 < lines.length ? RE_LIST.exec(lines[i + 1]) : null
            if (next && Math.abs(next[1].length - base) <= 1) i++
            else break
          }
        }
        out.push(list)
        continue
      }
      const para = [line]
      i++
      while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i)) para.push(lines[i++])
      out.push({ t: 'p', text: para.map((l) => l.trim()).join('\n') })
    }
    return out
  }

  // ---------- Inline ----------
  function safeUrl(raw) {
    const u = String(raw ?? '').trim().replace(/[\u0000-\u001f\u007f\s]+/g, '')
    if (!/^(https?:\/\/|mailto:)/i.test(u)) return null
    try {
      const parsed = new URL(u)
      return ['http:', 'https:', 'mailto:'].includes(parsed.protocol) ? parsed.href : null
    } catch {
      return null
    }
  }

  const PUNCT = '\\`*_{}[]()#+-.!|~<>"\''

  function findClose(s, from, delim) {
    let i = from
    while (i < s.length) {
      if (s[i] === '\\') {
        i += 2
        continue
      }
      if (s[i] === '`') {
        const run = /^`+/.exec(s.slice(i))[0]
        const end = s.indexOf(run, i + run.length)
        i = end < 0 ? i + run.length : end + run.length
        continue
      }
      if (s.startsWith(delim, i) && (delim.length > 1 || s[i + 1] !== delim) && s[i - 1] !== delim) return i
      i++
    }
    return -1
  }

  function parseInline(s, depth = 0) {
    const out = []
    let buf = ''
    const flush = () => {
      if (buf) out.push({ t: 'text', v: buf })
      buf = ''
    }
    const wordChar = (c) => !!c && /[\p{L}\p{N}]/u.test(c)
    let i = 0
    while (i < s.length) {
      const c = s[i]
      const rest = s.slice(i)
      if (c === '\\' && i + 1 < s.length && PUNCT.includes(s[i + 1])) {
        buf += s[i + 1]
        i += 2
        continue
      }
      if (c === '\n') {
        flush()
        out.push({ t: 'br' })
        i++
        continue
      }
      if (c === '`') {
        const run = /^`+/.exec(rest)[0]
        const end = s.indexOf(run, i + run.length)
        if (end > 0) {
          flush()
          out.push({ t: 'code', v: s.slice(i + run.length, end).replace(/^ (.+) $/, '$1') })
          i = end + run.length
          continue
        }
        buf += run
        i += run.length
        continue
      }
      if (depth < 10) {
        let m
        const two = rest.slice(0, 2)
        if ((two === '**' || two === '__' || two === '~~') && rest.length > 4 && !/\s/.test(rest[2]) && !(two === '__' && wordChar(s[i - 1]))) {
          const end = findClose(s, i + 2, two)
          if (end > i + 2 && !/\s/.test(s[end - 1])) {
            flush()
            out.push({ t: two === '~~' ? 'del' : 'strong', c: parseInline(s.slice(i + 2, end), depth + 1) })
            i = end + 2
            continue
          }
        }
        if ((c === '*' || c === '_') && rest.length > 2 && !/\s/.test(rest[1]) && rest[1] !== c && !(c === '_' && wordChar(s[i - 1]))) {
          const end = findClose(s, i + 1, c)
          if (end > i + 1 && !/\s/.test(s[end - 1]) && !(c === '_' && wordChar(s[end + 1]))) {
            flush()
            out.push({ t: 'em', c: parseInline(s.slice(i + 1, end), depth + 1) })
            i = end + 1
            continue
          }
        }
        if (c === '[' && (m = /^\[([^\]\n]{1,500})\]\(\s*<?([^\s()<>]{1,2000})>?(?:\s+"[^"\n]*")?\s*\)/.exec(rest))) {
          flush()
          const href = safeUrl(m[2])
          // Link inseguro (javascript:, data:, relativo...): só o texto, sem link.
          out.push(href ? { t: 'link', href, c: parseInline(m[1], depth + 1) } : { t: 'span', c: parseInline(m[1], depth + 1) })
          i += m[0].length
          continue
        }
        if (c === '<' && (m = /^<((?:https?:\/\/|mailto:)[^\s<>]{1,2000})>/i.exec(rest))) {
          const href = safeUrl(m[1])
          if (href) {
            flush()
            out.push({ t: 'link', href, c: [{ t: 'text', v: m[1] }] })
            i += m[0].length
            continue
          }
        }
        if ((c === 'h' || c === 'H') && !wordChar(s[i - 1]) && (m = /^https?:\/\/[^\s<>"'`]+/i.exec(rest))) {
          let url = m[0]
          while (/[.,;:!?)\]*_]$/.test(url) && !(url.endsWith(')') && url.split('(').length >= url.split(')').length)) url = url.slice(0, -1)
          const href = safeUrl(url)
          if (href) {
            flush()
            out.push({ t: 'link', href, c: [{ t: 'text', v: url }] })
            i += url.length
            continue
          }
        }
      }
      buf += c
      i++
    }
    flush()
    return out
  }

  // ---------- Realce de código ----------
  const KW = {
    js: 'async await break case catch class const continue debugger default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield interface type enum implements private public protected readonly as',
    py: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self print',
    sh: 'if then else elif fi for while do done case esac in function return export local echo exit set unset cd source',
    sql: 'select from where and or not insert into values update set delete create table alter drop index join left right inner outer on group by order having limit offset as distinct null is like in between union all case when then else end primary key foreign references default',
    c: 'auto break case char const continue default do double else enum extern float for goto if int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class public private protected new delete true false null nullptr namespace using package import func var go defer fn let mut impl pub use match struct trait self string bool',
    css: '',
    json: 'true false null'
  }
  const LANG = {
    js: 'js', javascript: 'js', ts: 'js', typescript: 'js', jsx: 'js', tsx: 'js', mjs: 'js', node: 'js',
    py: 'py', python: 'py',
    sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', powershell: 'sh', ps1: 'sh', pwsh: 'sh', console: 'sh', yaml: 'sh', yml: 'sh', toml: 'sh', ini: 'sh', dockerfile: 'sh',
    sql: 'sql',
    c: 'c', cpp: 'c', 'c++': 'c', cs: 'c', csharp: 'c', java: 'c', go: 'c', rust: 'c', rs: 'c', kotlin: 'c', swift: 'c', php: 'c',
    css: 'css', scss: 'css',
    json: 'json', jsonc: 'json'
  }
  const COMMENT = { js: '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/', c: '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/', css: '\\/\\*[\\s\\S]*?\\*\\/', py: '#[^\\n]*', sh: '#[^\\n]*', sql: '--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/', json: '(?!)' }

  // Lista de pedaços { cls, text }: cls = null (texto), 'c' (comentário), 's' (string), 'n' (número), 'k' (palavra-chave).
  function highlight(code, lang) {
    const g = LANG[String(lang || '').toLowerCase()]
    if (!g) return [{ cls: null, text: code }]
    const str = g === 'py' ? '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'' : '"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'' + (g === 'js' || g === 'sh' ? '|`(?:\\\\.|[^`\\\\])*`' : '')
    const re = new RegExp(`(${COMMENT[g]})|(${str})|(\\b\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?\\b|\\b0x[0-9a-f]+\\b)|([A-Za-z_$][\\w$]*)`, 'gi')
    const kws = new Set(KW[g].split(' ').filter(Boolean).map((k) => (g === 'sql' ? k.toLowerCase() : k)))
    const parts = []
    let last = 0
    let m
    while ((m = re.exec(code))) {
      if (m.index > last) parts.push({ cls: null, text: code.slice(last, m.index) })
      let cls = m[1] ? 'c' : m[2] ? 's' : m[3] ? 'n' : null
      if (m[4]) cls = kws.has(g === 'sql' ? m[4].toLowerCase() : m[4]) ? 'k' : null
      const prev = parts[parts.length - 1]
      if (!cls && prev && !prev.cls) prev.text += m[0]
      else parts.push({ cls, text: m[0] })
      last = m.index + m[0].length
    }
    if (last < code.length) parts.push({ cls: null, text: code.slice(last) })
    return parts
  }

  // ---------- Gráficos (```chart) ----------
  const PALETTE = ['#2563eb', '#f97316', '#16a34a', '#dc2626', '#9333ea', '#0891b2', '#ca8a04', '#db2777']

  // Valida o JSON do bloco ```chart. Lança erro com motivo se não der.
  function parseChart(text) {
    const spec = JSON.parse(text)
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('o gráfico deve ser um objeto JSON')
    const type = String(spec.type || 'bar').toLowerCase()
    if (!['bar', 'line', 'pie'].includes(type)) throw new Error('type deve ser bar, line ou pie')
    if (!Array.isArray(spec.datasets) || spec.datasets.length === 0) throw new Error('datasets vazio')
    const datasets = spec.datasets.slice(0, 8).map((d, k) => {
      if (!d || !Array.isArray(d.data)) throw new Error('cada dataset precisa de data: [números]')
      const data = d.data.slice(0, MAX_CHART_POINTS).map((v) => {
        const n = Number(v)
        if (!Number.isFinite(n)) throw new Error('data só aceita números')
        return n
      })
      return { label: String(d.label ?? `Série ${k + 1}`).slice(0, 60), data }
    })
    const n = Math.max(...datasets.map((d) => d.data.length))
    if (n === 0) throw new Error('data vazio')
    const labels = Array.from({ length: n }, (_, k) => String((Array.isArray(spec.labels) ? spec.labels[k] : undefined) ?? k + 1).slice(0, 40))
    if (type === 'pie' && datasets[0].data.some((v) => v < 0)) throw new Error('pizza não aceita valores negativos')
    return { type, title: String(spec.title ?? '').slice(0, 120), labels, datasets }
  }

  const fmt = (v) => (Math.abs(v) >= 1000 ? v.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) : String(Math.round(v * 100) / 100).replace('.', ','))

  function niceMax(v) {
    if (v <= 0) return 1
    const p = Math.pow(10, Math.floor(Math.log10(v)))
    for (const f of [1, 2, 2.5, 5, 10]) if (f * p >= v) return f * p
    return 10 * p
  }

  function chartSvg(doc, spec) {
    const W = 640
    const H = 360
    const el = (name, attrs, text) => {
      const e = doc.createElementNS(SVG_NS, name)
      for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, String(v))
      if (text !== undefined) e.textContent = text
      return e
    }
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart-svg', role: 'img', 'aria-label': spec.title || 'Gráfico' })
    if (spec.title) svg.appendChild(el('text', { x: W / 2, y: 22, 'text-anchor': 'middle', class: 'chart-title' }, spec.title))
    const multi = spec.type === 'pie' ? spec.labels : spec.datasets.map((d) => d.label)
    // Legenda embaixo.
    const legendY = H - 14
    let lx = 12
    multi.slice(0, 12).forEach((name, k) => {
      svg.appendChild(el('rect', { x: lx, y: legendY - 9, width: 10, height: 10, fill: PALETTE[k % PALETTE.length] }))
      svg.appendChild(el('text', { x: lx + 14, y: legendY, class: 'chart-label' }, name))
      lx += 24 + Math.min(name.length, 24) * 6.5
    })
    if (spec.type === 'pie') {
      const data = spec.datasets[0].data
      const total = data.reduce((a, b) => a + b, 0) || 1
      const cx = W / 2
      const cy = 40 + (H - 90) / 2
      const r = (H - 100) / 2
      let a0 = -Math.PI / 2
      data.forEach((v, k) => {
        const a1 = a0 + (v / total) * Math.PI * 2
        const fill = PALETTE[k % PALETTE.length]
        if (v / total >= 0.9999) svg.appendChild(el('circle', { cx, cy, r, fill }))
        else if (v > 0) {
          const large = a1 - a0 > Math.PI ? 1 : 0
          const p = (a) => `${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`
          svg.appendChild(el('path', { d: `M ${cx} ${cy} L ${p(a0)} A ${r} ${r} 0 ${large} 1 ${p(a1)} Z`, fill, stroke: '#fff', 'stroke-width': 1 }))
        }
        if (v / total > 0.04) {
          const am = (a0 + a1) / 2
          svg.appendChild(el('text', { x: (cx + r * 0.65 * Math.cos(am)).toFixed(1), y: (cy + r * 0.65 * Math.sin(am) + 4).toFixed(1), 'text-anchor': 'middle', class: 'chart-pie-label' }, `${Math.round((v / total) * 100)}%`))
        }
        a0 = a1
      })
      return svg
    }
    const left = 56
    const right = W - 16
    const top = spec.title ? 40 : 20
    const bottom = H - 58
    const all = spec.datasets.flatMap((d) => d.data)
    const minV = Math.min(0, ...all)
    const maxV = niceMax(Math.max(...all, 0)) || 1
    const lo = minV < 0 ? -niceMax(-minV) : 0
    const y = (v) => bottom - ((v - lo) / (maxV - lo)) * (bottom - top)
    for (let k = 0; k <= 4; k++) {
      const v = lo + ((maxV - lo) * k) / 4
      svg.appendChild(el('line', { x1: left, x2: right, y1: y(v).toFixed(1), y2: y(v).toFixed(1), class: 'chart-grid' }))
      svg.appendChild(el('text', { x: left - 6, y: (y(v) + 4).toFixed(1), 'text-anchor': 'end', class: 'chart-label' }, fmt(v)))
    }
    const n = spec.labels.length
    const slot = (right - left) / n
    const every = Math.ceil(n / 12)
    spec.labels.forEach((name, k) => {
      if (k % every) return
      svg.appendChild(el('text', { x: (left + slot * (k + 0.5)).toFixed(1), y: bottom + 16, 'text-anchor': 'middle', class: 'chart-label' }, name.length > 14 ? name.slice(0, 13) + '…' : name))
    })
    if (spec.type === 'bar') {
      const groups = spec.datasets.length
      const bw = (slot * 0.8) / groups
      spec.datasets.forEach((d, g) => {
        d.data.forEach((v, k) => {
          const x = left + slot * k + slot * 0.1 + bw * g
          const y0 = y(Math.max(v, 0))
          const h = Math.abs(y(v) - y(0))
          const r = el('rect', { x: x.toFixed(1), y: y0.toFixed(1), width: Math.max(bw - 1, 1).toFixed(1), height: Math.max(h, 0.5).toFixed(1), fill: PALETTE[g % PALETTE.length] })
          r.appendChild(el('title', {}, `${d.label} · ${spec.labels[k]}: ${fmt(v)}`))
          svg.appendChild(r)
        })
      })
    } else {
      spec.datasets.forEach((d, g) => {
        const color = PALETTE[g % PALETTE.length]
        const pts = d.data.map((v, k) => `${(left + slot * (k + 0.5)).toFixed(1)},${y(v).toFixed(1)}`)
        svg.appendChild(el('polyline', { points: pts.join(' '), fill: 'none', stroke: color, 'stroke-width': 2 }))
        d.data.forEach((v, k) => {
          const c = el('circle', { cx: (left + slot * (k + 0.5)).toFixed(1), cy: y(v).toFixed(1), r: 3, fill: color })
          c.appendChild(el('title', {}, `${d.label} · ${spec.labels[k]}: ${fmt(v)}`))
          svg.appendChild(c)
        })
      })
    }
    svg.appendChild(el('line', { x1: left, x2: right, y1: y(0).toFixed(1), y2: y(0).toFixed(1), class: 'chart-axis' }))
    return svg
  }

  // ---------- Blocos -> DOM ----------
  function inlineDom(doc, parent, nodes) {
    for (const n of nodes) {
      if (n.t === 'text') parent.appendChild(doc.createTextNode(n.v))
      else if (n.t === 'br') parent.appendChild(doc.createElement('br'))
      else if (n.t === 'code') {
        const e = doc.createElement('code')
        e.textContent = n.v
        parent.appendChild(e)
      } else if (n.t === 'link') {
        const a = doc.createElement('a')
        a.setAttribute('href', n.href)
        a.setAttribute('target', '_blank')
        a.setAttribute('rel', 'noopener noreferrer nofollow')
        inlineDom(doc, a, n.c)
        parent.appendChild(a)
      } else {
        const e = doc.createElement({ strong: 'strong', em: 'em', del: 'del', span: 'span' }[n.t] || 'span')
        inlineDom(doc, e, n.c)
        parent.appendChild(e)
      }
    }
  }

  function codeBlock(doc, text, lang, note) {
    const wrap = doc.createElement('div')
    wrap.className = 'code-block'
    if (note) {
      const p = doc.createElement('div')
      p.className = 'render-note'
      p.textContent = note
      wrap.appendChild(p)
    }
    const pre = doc.createElement('pre')
    const code = doc.createElement('code')
    if (lang) code.className = 'lang-' + lang.replace(/[^a-z0-9+#-]/g, '')
    for (const part of highlight(text, lang)) {
      if (!part.cls) code.appendChild(doc.createTextNode(part.text))
      else {
        const s = doc.createElement('span')
        s.className = 'hl-' + part.cls
        s.textContent = part.text
        code.appendChild(s)
      }
    }
    pre.appendChild(code)
    wrap.appendChild(pre)
    return wrap
  }

  function blocksDom(doc, parent, blocks) {
    for (const b of blocks) {
      if (b.t === 'p') {
        const p = doc.createElement('p')
        inlineDom(doc, p, parseInline(b.text))
        parent.appendChild(p)
      } else if (b.t === 'h') {
        const h = doc.createElement('h' + Math.min(6, Math.max(1, b.level)))
        inlineDom(doc, h, parseInline(b.text))
        parent.appendChild(h)
      } else if (b.t === 'hr') parent.appendChild(doc.createElement('hr'))
      else if (b.t === 'quote') {
        const q = doc.createElement('blockquote')
        blocksDom(doc, q, b.children)
        parent.appendChild(q)
      } else if (b.t === 'list') {
        const l = doc.createElement(b.ordered ? 'ol' : 'ul')
        if (b.ordered && b.start !== 1) l.setAttribute('start', String(b.start))
        for (const item of b.items) {
          const li = doc.createElement('li')
          // Item de uma linha: sem <p> (fica compacto).
          if (item.length === 1 && item[0].t === 'p') inlineDom(doc, li, parseInline(item[0].text))
          else blocksDom(doc, li, item)
          l.appendChild(li)
        }
        parent.appendChild(l)
      } else if (b.t === 'table') {
        const wrap = doc.createElement('div')
        wrap.className = 'table-wrap'
        const table = doc.createElement('table')
        const thead = doc.createElement('thead')
        const tr = doc.createElement('tr')
        const cols = b.head.length
        b.head.forEach((cell, k) => {
          const th = doc.createElement('th')
          if (b.align[k]) th.className = 'al-' + b.align[k]
          inlineDom(doc, th, parseInline(cell))
          tr.appendChild(th)
        })
        thead.appendChild(tr)
        table.appendChild(thead)
        const tbody = doc.createElement('tbody')
        for (const row of b.rows) {
          const r = doc.createElement('tr')
          for (let k = 0; k < cols; k++) {
            const td = doc.createElement('td')
            if (b.align[k]) td.className = 'al-' + b.align[k]
            inlineDom(doc, td, parseInline(row[k] ?? ''))
            r.appendChild(td)
          }
          tbody.appendChild(r)
        }
        table.appendChild(tbody)
        wrap.appendChild(table)
        parent.appendChild(wrap)
      } else if (b.t === 'code') {
        if (b.lang === 'chart') {
          try {
            const fig = doc.createElement('figure')
            fig.className = 'chart'
            fig.appendChild(chartSvg(doc, parseChart(b.text)))
            parent.appendChild(fig)
          } catch (err) {
            parent.appendChild(codeBlock(doc, b.text, 'json', `Não consegui desenhar o gráfico (${err && err.message ? err.message : 'erro'}). Mostrando o código.`))
          }
        } else if (b.lang === 'mermaid') {
          // Desenhado depois, de forma assíncrona (enhance). Até lá, e se falhar, fica o código.
          const box = codeBlock(doc, b.text, '')
          box.className = 'code-block mermaid-pending'
          box.setAttribute('data-mermaid', '1')
          parent.appendChild(box)
        } else parent.appendChild(codeBlock(doc, b.text, b.lang))
      }
    }
  }

  function render(doc, text) {
    const frag = doc.createDocumentFragment()
    blocksDom(doc, frag, parseBlocks(text))
    return frag
  }

  // ---------- Mermaid (só no navegador, carregado sob demanda) ----------
  // A SVG do mermaid nunca entra no DOM da página: vira um <img> (blob:). SVG dentro de <img> não roda
  // script nem carrega nada de fora, e o CSP da página fica igual (sem 'unsafe-inline').
  const mermaidCache = new Map() // fonte -> Promise<url do blob | null>
  let mermaidLoad = null

  function loadMermaid(doc) {
    if (!mermaidLoad) {
      mermaidLoad = new Promise((resolve, reject) => {
        const s = doc.createElement('script')
        s.src = '/static/vendor/mermaid.min.js'
        s.async = true
        s.onload = () => {
          const m = root.mermaid
          if (!m) return reject(new Error('mermaid não carregou'))
          m.initialize({ startOnLoad: false, securityLevel: 'strict' })
          resolve(m)
        }
        s.onerror = () => reject(new Error('não consegui baixar o mermaid'))
        doc.head.appendChild(s)
      })
      mermaidLoad.catch(() => {
        mermaidLoad = null // tenta de novo na próxima vez
      })
    }
    return mermaidLoad
  }

  let mermaidSeq = 0
  function mermaidUrl(doc, src) {
    if (!mermaidCache.has(src)) {
      const p = loadMermaid(doc)
        .then((m) => m.render('hbm' + ++mermaidSeq, src))
        .then((r) => {
          const svg = r && typeof r.svg === 'string' ? r.svg : ''
          if (!/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/.test(svg)) throw new Error('mermaid não devolveu SVG')
          return URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
        })
        .catch((err) => {
          mermaidCache.delete(src)
          throw err
        })
      mermaidCache.set(src, p)
    }
    return mermaidCache.get(src)
  }

  function enhance(doc, container) {
    const boxes = container.querySelectorAll('[data-mermaid]')
    for (const box of boxes) {
      box.removeAttribute('data-mermaid')
      const src = box.querySelector('code').textContent
      mermaidUrl(doc, src).then(
        (url) => {
          if (!box.isConnected) return
          const fig = doc.createElement('figure')
          fig.className = 'mermaid-figure'
          const img = doc.createElement('img')
          img.alt = 'Diagrama'
          img.src = url
          fig.appendChild(img)
          box.replaceWith(fig)
        },
        (err) => {
          if (!box.isConnected) return
          box.classList.remove('mermaid-pending')
          const note = doc.createElement('div')
          note.className = 'render-note'
          note.textContent = `Não consegui desenhar o diagrama (${String((err && err.message) || 'erro').slice(0, 160)}). Mostrando o código.`
          box.insertBefore(note, box.firstChild)
        }
      )
    }
  }

  const api = { parseBlocks, parseInline, safeUrl, highlight, parseChart, render, enhance }
  root.HBRender = api
})(globalThis)
