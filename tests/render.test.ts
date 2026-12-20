// Page renderer (public/render.js) with a fake document: only checks the built node tree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import '../public/render.js'

const R = (globalThis as any).HBRender

class FakeNode {
  nodeName: string
  ns: string | null
  childNodes: FakeNode[] = []
  attrs = new Map<string, string>()
  text = ''
  constructor(name: string, ns: string | null = null) {
    this.nodeName = name
    this.ns = ns
  }
  appendChild(n: FakeNode) {
    if (n.nodeName === '#fragment') this.childNodes.push(...n.childNodes)
    else this.childNodes.push(n)
    return n
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
  }
  removeAttribute(k: string) {
    this.attrs.delete(k)
  }
  set className(v: string) {
    this.attrs.set('class', v)
  }
  get className() {
    return this.attrs.get('class') ?? ''
  }
  set textContent(v: string) {
    this.childNodes = [Object.assign(new FakeNode('#text'), { text: String(v) })]
  }
  get textContent(): string {
    return this.nodeName === '#text' ? this.text : this.childNodes.map((c) => c.textContent).join('')
  }
}

const doc = {
  createElement: (n: string) => new FakeNode(n.toLowerCase()),
  createElementNS: (ns: string, n: string) => new FakeNode(n, ns),
  createTextNode: (t: string) => Object.assign(new FakeNode('#text'), { text: t }),
  createDocumentFragment: () => new FakeNode('#fragment')
}

function render(md: string): FakeNode {
  const root = new FakeNode('div')
  root.appendChild(R.render(doc, md))
  return root
}

function all(n: FakeNode): FakeNode[] {
  return [n, ...n.childNodes.flatMap(all)]
}

// HTML of what was built (escaped text), only for comparing in the tests.
function html(n: FakeNode): string {
  if (n.nodeName === '#text') return n.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const attrs = [...n.attrs].map(([k, v]) => ` ${k}="${v}"`).join('')
  const inner = n.childNodes.map(html).join('')
  return n.nodeName === 'div' && !attrs ? inner : `<${n.nodeName}${attrs}>${inner}</${n.nodeName}>`
}

function assertSafe(root: FakeNode) {
  for (const n of all(root)) {
    assert.ok(!['script', 'iframe', 'img', 'object', 'embed', 'style', 'link', 'foreignobject'].includes(n.nodeName.toLowerCase()), `forbidden element: ${n.nodeName}`)
    for (const [k, v] of n.attrs) {
      assert.ok(!/^on/i.test(k), `forbidden attribute: ${k}`)
      assert.ok(k !== 'style', 'style inline')
      if (k === 'href') assert.match(v, /^(https?:|mailto:)/)
    }
  }
}

test('table becomes <table> with header, alignment and inline inside cells', () => {
  const root = render('| Name | Qty |\n|:-----|----:|\n| **Ana** | 3 |\n| Bia \\| B | `7` |')
  assert.equal(
    html(root),
    '<div class="table-wrap"><table><thead><tr><th class="al-left">Name</th><th class="al-right">Qty</th></tr></thead>' +
      '<tbody><tr><td class="al-left"><strong>Ana</strong></td><td class="al-right">3</td></tr>' +
      '<tr><td class="al-left">Bia | B</td><td class="al-right"><code>7</code></td></tr></tbody></table></div>'
  )
})

test('javascript: link (and data:, relative) does not become a link; http/https/mailto do, with rel and target', () => {
  const root = render('[click](javascript:alert(1)) [x](JaVaScRiPt:alert(1)) [d](data:text/html,hi) [r](/api/me) [ok](https://example.com/a?b=1) <mailto:a@b.com> and https://site.com/x.')
  assertSafe(root)
  const links = all(root).filter((n) => n.nodeName === 'a')
  assert.deepEqual(links.map((a) => a.attrs.get('href')), ['https://example.com/a?b=1', 'mailto:a@b.com', 'https://site.com/x'])
  for (const a of links) {
    assert.equal(a.attrs.get('target'), '_blank')
    assert.equal(a.attrs.get('rel'), 'noopener noreferrer nofollow')
  }
  assert.match(root.textContent, /click/)
  assert.ok(!html(root).includes('href="javascript'))
  assert.equal(R.safeUrl('java\nscript:alert(1)'), null)
  assert.equal(R.safeUrl(' javascript:alert(1)'), null)
})

test('<script>, <img onerror> and <iframe> show up as text', () => {
  const evil = '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<iframe src="https://evil.com"></iframe>\n\n- <b onclick="x()">item</b>\n\n| <svg onload=alert(1)> |\n|---|\n| <style>*{}</style> |'
  const root = render(evil)
  assertSafe(root)
  const text = root.textContent
  assert.ok(text.includes('<script>alert(1)</script>'))
  assert.ok(text.includes('<img src=x onerror="alert(1)">'))
  assert.ok(text.includes('<iframe src="https://evil.com"></iframe>'))
  assert.ok(text.includes('<svg onload=alert(1)>'))
  // Also inside code, chart and mermaid blocks.
  assertSafe(render('```html\n<script>alert(1)</script>\n```\n\n```chart\n{"type":"bar","title":"<img onerror=x>","labels":["<script>"],"datasets":[{"label":"<b>","data":[1]}]}\n```\n\n```mermaid\ngraph TD; A["<img src=x onerror=alert(1)>"]-->B\n```'))
})

test('nested lists, ordered lists and lists with paragraphs', () => {
  const root = render('- one\n- two\n  - two.a\n  - two.b\n    1. deep\n- three\n\n3. c\n4. d')
  assert.equal(
    html(root),
    '<ul><li>one</li><li><p>two</p><ul><li>two.a</li><li><p>two.b</p><ol><li>deep</li></ol></li></ul></li><li>three</li></ul><ol start="3"><li>c</li><li>d</li></ol>'
  )
})

test('code blocks: language, highlighting with spans, literal content; an unclosed block runs to the end', () => {
  const root = render('Before\n\n```js\nconst x = "<b>" // note\n```\n\n```\n**not bold**\n```\n\n```python\ndef f(): return 1')
  assertSafe(root)
  const codes = all(root).filter((n) => n.nodeName === 'code')
  assert.equal(codes.length, 3)
  assert.equal(codes[0].className, 'lang-js')
  assert.equal(codes[0].textContent, 'const x = "<b>" // note')
  const spans = codes[0].childNodes.filter((n) => n.nodeName === 'span').map((n) => [n.className, n.textContent])
  assert.deepEqual(spans, [['hl-k', 'const'], ['hl-s', '"<b>"'], ['hl-c', '// note']])
  assert.equal(codes[1].textContent, '**not bold**')
  assert.equal(codes[2].textContent, 'def f(): return 1')
  assert.ok(!all(root).some((n) => n.nodeName === 'strong'))
})

test('headings, emphasis, strikethrough, quote, rule, line break and escapes', () => {
  const root = render('## Title *x*\n\nA **bold** and *italic* and _also_ and ~~struck~~ and snake_case_name and 2*3*4.\nline 2 \\*literal\\*\n\n> quote\n\n---')
  assert.equal(
    html(root),
    '<h2>Title <em>x</em></h2><p>A <strong>bold</strong> and <em>italic</em> and <em>also</em> and <del>struck</del> and snake_case_name and 2<em>3</em>4.<br></br>line 2 *literal*</p><blockquote><p>quote</p></blockquote><hr></hr>'
  )
})

test('```chart becomes SVG (bar, line, pie); invalid JSON shows the code with a notice', () => {
  const bar = render('```chart\n{"type":"bar","title":"Sales","labels":["Jan","Feb"],"datasets":[{"label":"2025","data":[3,5]},{"label":"2026","data":[4,-1]}]}\n```')
  const svg = all(bar).find((n) => n.nodeName === 'svg')!
  assert.equal(svg.ns, 'http://www.w3.org/2000/svg')
  assert.equal(all(bar).filter((n) => n.nodeName === 'rect' && n.childNodes.some((c) => c.nodeName === 'title')).length, 4) // 2 series x 2 labels (not counting the legend)
  assert.ok(bar.textContent.includes('Sales'))
  const line = render('```chart\n{"type":"line","labels":["a","b","c"],"datasets":[{"label":"s","data":[1,2,3]}]}\n```')
  assert.equal(all(line).filter((n) => n.nodeName === 'polyline').length, 1)
  const pie = render('```chart\n{"type":"pie","labels":["a","b"],"datasets":[{"data":[1,3]}]}\n```')
  assert.equal(all(pie).filter((n) => n.nodeName === 'path').length, 2)
  for (const bad of ['{nothing', '{"type":"radar","datasets":[{"data":[1]}]}', '{"type":"bar","datasets":[{"data":["x"]}]}', '[]']) {
    const r = render('```chart\n' + bad + '\n```')
    assert.ok(!all(r).some((n) => n.nodeName === 'svg'), bad)
    assert.match(r.textContent, /Could not draw the chart/)
    assert.ok(r.textContent.includes(bad))
  }
})

test('```mermaid stays as code marked to be drawn later', () => {
  const root = render('```mermaid\ngraph TD; A-->B\n```')
  const box = all(root).find((n) => n.attrs.get('data-mermaid') === '1')!
  assert.ok(box)
  assert.equal(box.textContent, 'graph TD; A-->B')
})
