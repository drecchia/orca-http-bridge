# public/vendor

Bibliotecas de terceiros servidas pelo próprio bridge (sem CDN). O servidor só entrega os arquivos da lista fixa em `src/core/server.ts` (`STATIC_FILES`); este README não é servido.

| Arquivo | Pacote | Versão | Licença | sha256 | Tamanho |
|---|---|---|---|---|---|
| `mermaid.min.js` | [mermaid](https://www.npmjs.com/package/mermaid) | 13.0.0 (tag `latest` no npm) | MIT, Copyright (c) 2014 - 2026 Knut Sveidqvist | `bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5` | 2661855 bytes |

Origem: tarball do registro npm. Numa pasta temporária vazia, fora do repositório:

```sh
npm pack mermaid@13.0.0
tar -xzf mermaid-13.0.0.tgz
sha256sum package/dist/mermaid.min.js   # deve bater com a tabela
cp package/dist/mermaid.min.js <repo>/public/vendor/mermaid.min.js
```

Só `dist/mermaid.min.js` foi copiado. Os avisos de terceiros que o mermaid embute estão no comentário do topo do próprio arquivo.

Uso (`public/render.js`): carregado só quando uma resposta tem um bloco ```mermaid, com `securityLevel: 'strict'`. A SVG gerada nunca entra no DOM da página: vira um `<img>` com URL `blob:` (SVG em `<img>` não roda script nem carrega nada de fora). Por isso o CSP continua sem `'unsafe-inline'` e sem `'unsafe-eval'`.

Atualizar: repita os passos com a nova versão, rode os testes e o teste no navegador, e troque versão e sha256 aqui.
