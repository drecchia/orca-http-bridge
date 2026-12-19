// Renderizador da página (public/render.js) com um document falso: só confere a árvore de nós montada.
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

// HTML do que foi montado (texto escapado), só para comparar nos testes.
function html(n: FakeNode): string {
  if (n.nodeName === '#text') return n.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const attrs = [...n.attrs].map(([k, v]) => ` ${k}="${v}"`).join('')
  const inner = n.childNodes.map(html).join('')
  return n.nodeName === 'div' && !attrs ? inner : `<${n.nodeName}${attrs}>${inner}</${n.nodeName}>`
}

function assertSafe(root: FakeNode) {
  for (const n of all(root)) {
    assert.ok(!['script', 'iframe', 'img', 'object', 'embed', 'style', 'link', 'foreignobject'].includes(n.nodeName.toLowerCase()), `elemento proibido: ${n.nodeName}`)
    for (const [k, v] of n.attrs) {
      assert.ok(!/^on/i.test(k), `atributo proibido: ${k}`)
      assert.ok(k !== 'style', 'style inline')
      if (k === 'href') assert.match(v, /^(https?:|mailto:)/)
    }
  }
}

test('tabela vira <table> com cabeçalho, alinhamento e inline dentro das células', () => {
  const root = render('| Nome | Qtd |\n|:-----|----:|\n| **Ana** | 3 |\n| Bia \\| B | `7` |')
  assert.equal(
    html(root),
    '<div class="table-wrap"><table><thead><tr><th class="al-left">Nome</th><th class="al-right">Qtd</th></tr></thead>' +
      '<tbody><tr><td class="al-left"><strong>Ana</strong></td><td class="al-right">3</td></tr>' +
      '<tr><td class="al-left">Bia | B</td><td class="al-right"><code>7</code></td></tr></tbody></table></div>'
  )
})

test('link javascript: (e data:, relativo) não vira link; http/https/mailto viram, com rel e target', () => {
  const root = render('[clique](javascript:alert(1)) [x](JaVaScRiPt:alert(1)) [d](data:text/html,oi) [r](/api/me) [ok](https://exemplo.com/a?b=1) <mailto:a@b.com> e https://site.com/x.')
  assertSafe(root)
  const links = all(root).filter((n) => n.nodeName === 'a')
  assert.deepEqual(links.map((a) => a.attrs.get('href')), ['https://exemplo.com/a?b=1', 'mailto:a@b.com', 'https://site.com/x'])
  for (const a of links) {
    assert.equal(a.attrs.get('target'), '_blank')
    assert.equal(a.attrs.get('rel'), 'noopener noreferrer nofollow')
  }
  assert.match(root.textContent, /clique/)
  assert.ok(!html(root).includes('href="javascript'))
  assert.equal(R.safeUrl('java\nscript:alert(1)'), null)
  assert.equal(R.safeUrl(' javascript:alert(1)'), null)
})

test('<script>, <img onerror> e <iframe> aparecem como texto', () => {
  const evil = '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<iframe src="https://mau.com"></iframe>\n\n- <b onclick="x()">item</b>\n\n| <svg onload=alert(1)> |\n|---|\n| <style>*{}</style> |'
  const root = render(evil)
  assertSafe(root)
  const text = root.textContent
  assert.ok(text.includes('<script>alert(1)</script>'))
  assert.ok(text.includes('<img src=x onerror="alert(1)">'))
  assert.ok(text.includes('<iframe src="https://mau.com"></iframe>'))
  assert.ok(text.includes('<svg onload=alert(1)>'))
  // Também dentro de blocos de código, gráfico e mermaid.
  assertSafe(render('```html\n<script>alert(1)</script>\n```\n\n```chart\n{"type":"bar","title":"<img onerror=x>","labels":["<script>"],"datasets":[{"label":"<b>","data":[1]}]}\n```\n\n```mermaid\ngraph TD; A["<img src=x onerror=alert(1)>"]-->B\n```'))
})

test('listas aninhadas, ordenadas e com parágrafo', () => {
  const root = render('- um\n- dois\n  - dois.a\n  - dois.b\n    1. fundo\n- três\n\n3. c\n4. d')
  assert.equal(
    html(root),
    '<ul><li>um</li><li><p>dois</p><ul><li>dois.a</li><li><p>dois.b</p><ol><li>fundo</li></ol></li></ul></li><li>três</li></ul><ol start="3"><li>c</li><li>d</li></ol>'
  )
})

test('blocos de código: linguagem, realce por spans, conteúdo literal; bloco sem fechamento vai até o fim', () => {
  const root = render('Antes\n\n```js\nconst x = "<b>" // nota\n```\n\n```\n**não é negrito**\n```\n\n```python\ndef f(): return 1')
  assertSafe(root)
  const codes = all(root).filter((n) => n.nodeName === 'code')
  assert.equal(codes.length, 3)
  assert.equal(codes[0].className, 'lang-js')
  assert.equal(codes[0].textContent, 'const x = "<b>" // nota')
  const spans = codes[0].childNodes.filter((n) => n.nodeName === 'span').map((n) => [n.className, n.textContent])
  assert.deepEqual(spans, [['hl-k', 'const'], ['hl-s', '"<b>"'], ['hl-c', '// nota']])
  assert.equal(codes[1].textContent, '**não é negrito**')
  assert.equal(codes[2].textContent, 'def f(): return 1')
  assert.ok(!all(root).some((n) => n.nodeName === 'strong'))
})

test('títulos, ênfase, riscado, citação, linha, quebra de linha e escapes', () => {
  const root = render('## Título *x*\n\nUm **negrito** e *itálico* e _também_ e ~~riscado~~ e snake_case_nome e 2*3*4.\nlinha 2 \\*literal\\*\n\n> citação\n\n---')
  assert.equal(
    html(root),
    '<h2>Título <em>x</em></h2><p>Um <strong>negrito</strong> e <em>itálico</em> e <em>também</em> e <del>riscado</del> e snake_case_nome e 2<em>3</em>4.<br></br>linha 2 *literal*</p><blockquote><p>citação</p></blockquote><hr></hr>'
  )
})

test('```chart vira SVG (bar, line, pie); JSON inválido mostra o código com aviso', () => {
  const bar = render('```chart\n{"type":"bar","title":"Vendas","labels":["Jan","Fev"],"datasets":[{"label":"2025","data":[3,5]},{"label":"2026","data":[4,-1]}]}\n```')
  const svg = all(bar).find((n) => n.nodeName === 'svg')!
  assert.equal(svg.ns, 'http://www.w3.org/2000/svg')
  assert.equal(all(bar).filter((n) => n.nodeName === 'rect' && n.childNodes.some((c) => c.nodeName === 'title')).length, 4) // 2 séries x 2 rótulos (fora a legenda)
  assert.ok(bar.textContent.includes('Vendas'))
  const line = render('```chart\n{"type":"line","labels":["a","b","c"],"datasets":[{"label":"s","data":[1,2,3]}]}\n```')
  assert.equal(all(line).filter((n) => n.nodeName === 'polyline').length, 1)
  const pie = render('```chart\n{"type":"pie","labels":["a","b"],"datasets":[{"data":[1,3]}]}\n```')
  assert.equal(all(pie).filter((n) => n.nodeName === 'path').length, 2)
  for (const bad of ['{nada', '{"type":"radar","datasets":[{"data":[1]}]}', '{"type":"bar","datasets":[{"data":["x"]}]}', '[]']) {
    const r = render('```chart\n' + bad + '\n```')
    assert.ok(!all(r).some((n) => n.nodeName === 'svg'), bad)
    assert.match(r.textContent, /Não consegui desenhar o gráfico/)
    assert.ok(r.textContent.includes(bad))
  }
})

test('```mermaid fica como código marcado para desenhar depois', () => {
  const root = render('```mermaid\ngraph TD; A-->B\n```')
  const box = all(root).find((n) => n.attrs.get('data-mermaid') === '1')!
  assert.ok(box)
  assert.equal(box.textContent, 'graph TD; A-->B')
})
