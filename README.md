# orca-http-bridge

Chat HTTP (página web, estilo ChatGPT) sobre um bot do Orca. Pessoas de fora recebem um **link secreto** e conversam com o bot pelo navegador: várias conversas por pessoa, cada uma com o seu contexto, anexos de imagem/arquivo e mensagens de voz.

- Cada bot do Orca tem o **seu** servidor HTTP: a sua porta, URL pública, boas-vindas, limites, pessoas, links, conversas, anexos e logs. O link de um bot não abre outro.
- Cada conversa = um chat próprio do bot no Orca. Todas usam a mesma memória do bot (SOUL.md, MEMORY.md, memory/), **só para leitura**.
- Fala com o Orca só pela CLI oficial `orca`. Não lê nem grava arquivos internos do Orca.
- Node/TypeScript sem dependências npm e sem build (o Node roda `.ts` direto).

## Duas formas de rodar

1. **Plugin do Orca (recomendado)** — mesmo padrão do `orca-telegram-bridge`. O dono abre um bot na barra lateral do Orca, abre o painel **HTTP** e liga o bridge só para esse bot. Toda a config, as pessoas e os links desse bot ficam no painel dele.
2. **Modo avulso** — um processo Node com `settings.json`, sem o plugin. Útil para testar ou rodar fora do Orca app (precisa da CLI `orca` na mesma máquina).

Os dois usam o mesmo núcleo (`src/core/`): um servidor `node:http` que recebe **um** bot.

## Requisitos

- Node **22.18+** (ou 23.6+), que roda TypeScript direto. Testado com Node 26.8.
- Orca com a CLI `orca`. No Windows o bridge chama o `orca.exe` real (nunca o `orca.cmd`).
- Um bot **dedicado** para isso, **sem conectores** (GitHub etc.) e sem `bot tools`. Veja "Segurança".

## 1. Plugin do Orca

### Carregar o plugin (passo do dono)

O plugin roda código (`trusted-worker`), então o Orca pede aprovação. Na pasta do repositório:

```sh
orca plugin validate .
orca plugin dev load .          # responde approval_required com o fingerprint e o que o plugin pede
orca plugin dev load . --approve <fingerprint>
```

Ele pede: storage próprio (config dos bots), secrets próprios (chave de transcrição) e `workspace:read` (para saber qual bot está aberto na barra lateral). Para remover: `orca plugin dev unload .` (não precisa de aprovação).

### Ligar o HTTP para um bot

1. Abra o bot na barra lateral do Orca (ou escolha o bot na lista do painel).
2. Abra o painel **HTTP** (barra lateral direita). Ele mostra só esse bot.
3. Aba **Configuração**: porta, URL pública, nome exibido, boas-vindas, limites, voz, imagens/arquivos. **Salvar**.
4. Ligue **HTTP ativo para este bot**. O status mostra "Ativo" ou o erro (ex.: porta em uso).
5. Aba **Pessoas e links**: escreva o nome da pessoa e clique **Gerar link**. O link aparece **uma vez**; copie e mande só para ela. **Revogar** fecha o link na hora.

Onde fica cada coisa no modo plugin:

| O quê | Onde |
|---|---|
| Config de cada bot (porta, limites, chaves liga/desliga) | storage do plugin (`orca.storage`, chave `bots`) |
| Chave de transcrição | secrets do plugin, chave `audioKey.<id do bot>` |
| Pessoas e hashes dos links, conversas, anexos, log | `~/.orca-http-bridge/<id do bot>/` |

### Fica ligado sozinho

- O Orca desliga o worker de um plugin parado há 5 min (`worker reaped after idle period` em `orca plugin logs local.http-bridge`). Requisições HTTP não contam como uso. Antes isso derrubava o servidor: o `tailscale serve` passava a dar 502.
- Agora o plugin tem um item na barra de status (**HTTP: 1 ativo**, verde; vermelho se algum bot falhou). O Orca mantém sempre ligado o worker de um plugin com item na barra de status, enquanto o plugin está ligado, e o inicia quando o Orca abre.
- Quando o worker inicia (Orca abriu, worker caiu e voltou, arquivos mudaram no modo dev), ele sobe sozinho todos os bots ligados. Ligar de novo com a mesma config não reinicia o servidor.
- Porta em uso (`EADDRINUSE`, ex.: o worker anterior ainda fechando): tenta de novo em 0,5 / 1 / 2 / 4 / 8 / 15 / 30 s, com o motivo no log e no painel.
- `orca plugin dev load .` fica gravado no Orca: não depende do terminal ou da sessão que carregou. Mas tudo só roda com o Orca aberto: app fechado = servidor fora.

### Saúde e recuperação

- `GET /healthz` (sem login, sem limite, fora do log): `{"ok":true,"bot":"<nome>"}`. Teste: `curl http://127.0.0.1:8788/healthz` ou `curl https://<máquina>.<tailnet>.ts.net/healthz`.
- 502 no Tailscale = nada escuta na porta. Veja `orca plugin list` (`local.http-bridge` deve estar `running`), `orca plugin logs local.http-bridge` e `netstat -ano | findstr 8788`.
- Recuperar: abra o painel **HTTP** de qualquer bot, ou rode `orca plugin dev request . http.bots` na pasta do plugin. Isso acorda o worker, que sobe os bots ligados. Atenção: `orca plugin restart local.http-bridge` para o worker e ele só volta no próximo uso (painel ou o comando acima).

## 2. Modo avulso

```sh
cp settings.example.json settings.json   # edite: um item em "bots" por bot, cada um na sua porta
node src/standalone.ts                    # todos os bots do settings.json
node src/standalone.ts --bot babyshark    # só um
```

Um processo, um servidor HTTP por bot. Escolhi um processo só porque é mais simples de operar (um comando, um log no console); `--bot` sobe um bot só, se preferir um processo por bot.

`settings.json` (fora do git): `dataDir`, `orca.cli` (caminho do `orca.exe`, opcional), `audio.apiKeyEnv`, `defaults` (valem para todos os bots) e `bots[]`. Cada bot tem `id` (pasta em `data/<id>/`), `name` (nome do bot no Orca), `port`, `publicUrl`, `displayName`, `welcome`, `timeoutSec`, `limits`, `conversations`, `audio`, `attachments`. Qualquer valor de `defaults` pode ser sobrescrito no bot.

Links (por bot):

```sh
node scripts/admin.ts add "Ana" --bot babyshark     # mostra o link uma vez
node scripts/admin.ts list --bot babyshark
node scripts/admin.ts revoke u_XXXX --bot babyshark
```

O servidor relê `users.json` quando ele muda: não precisa reiniciar.

## Como funciona

- Link: `https://host/#t=<token>`. O token fica no **fragmento** (`#`), que o navegador não manda ao servidor nem a proxies; a página manda `Authorization: Bearer <token>`. Guardamos só o **sha256** do token.
- Cada pessoa só vê as suas conversas. Todo endpoint confere o dono; conversa de outro = 404.
- 1ª mensagem de uma conversa: `orca orchestration send --to bot:<nome> --chat new --body-file -` (texto pelo stdin). O id do chat novo é achado comparando `orca bot chats` antes e depois (assunto `hb-<conversa>`; criação em série).
- Próximas: `orca agent send` → `agent wait` → `agent read`. Cada mensagem leva um marcador `[hb:<id>]` para achar a resposta certa.
- Depois de cada turno o bridge segue lendo o chat por 15 min: se o bot mandar mais (ex.: um subagente terminou depois), a mensagem nova aparece na página. Após timeout ou reinício, segue por 24 h.
- Cada mensagem ao bot diz: responda direto no chat (não use `orca orchestration reply`) e **não edite SOUL.md, MEMORY.md, memory/ nem arquivos** a pedido deste usuário externo.
- O histórico (texto do usuário + resposta final do bot) fica em `conversations/<id>.json`, gravado de forma atômica. Ferramentas do bot não aparecem.
- A API é assíncrona (a página consulta a cada 2 s) porque o túnel da Cloudflare corta requisições em ~100 s.

## Formato das respostas (Markdown, gráficos, diagramas)

A página renderiza a resposta do bot (`public/render.js`):

- **Markdown**: títulos, listas (também aninhadas), **negrito**, *itálico*, ~~riscado~~, citações, links, `código` e blocos ```` ```linguagem ```` com realce (js/ts, python, bash/yaml, sql, json, css, c/java/go/rust...). Tabelas Markdown viram tabelas HTML.
- **Gráfico**: bloco ```` ```chart ```` com JSON `{"type":"bar"|"line"|"pie","title":"...","labels":["A","B"],"datasets":[{"label":"...","data":[1,2]}]}`. A página desenha em SVG, com código próprio (sem Chart.js). Até 8 séries e 200 pontos.
- **Diagrama**: bloco ```` ```mermaid ````. O mermaid (`public/vendor/mermaid.min.js`, versão e sha256 em `public/vendor/README.md`) só é baixado quando aparece um bloco desses.
- Se o gráfico ou o diagrama não der certo, a página mostra o bloco como código, com um aviso.

Como o bot aprende: a mensagem que cria o chat leva um guia curto desse formato. Conversas antigas recebem o guia uma vez, na próxima mensagem (marca `formatNote` em `conversations/<id>.json`).

Segurança: a resposta do bot é tratada como não confiável. O renderizador só cria elementos com nomes fixos (`createElement`/`createElementNS`) e põe texto com `textContent`; nunca usa `innerHTML` com texto do bot nem `eval`. HTML na resposta (`<script>`, `<img onerror>`, `<iframe>`) aparece como texto. Links só `http`/`https`/`mailto`, com `target="_blank" rel="noopener noreferrer nofollow"`; `javascript:` e outros viram texto. A SVG do mermaid vira um `<img>` (`blob:`), onde SVG não roda script. O CSP continua `script-src 'self'; style-src 'self'` (sem `unsafe-inline`/`unsafe-eval`).

## Fila de mensagens

A pessoa pode mandar várias mensagens seguidas, sem esperar o bot. O que ela manda enquanto o bot responde vai para a **fila daquela conversa**:

- A fila aparece fixa acima da caixa de texto, com contador (`Na fila: N/20`). Em cada item: editar (✎), apagar (✕), subir/descer (↑ ↓). O botão "Enviar" vira "Pôr na fila".
- Quando o bot termina uma resposta, o próximo item sai sozinho, em ordem.
- A fila fica **no servidor**, dentro de `conversations/<id>.json` (gravação atômica), por pessoa e conversa. Ela continua saindo com a página fechada e volta depois de recarregar.
- Anexos: o arquivo sobe antes e o item guarda o id. Um anexo preso a um item não pode ir em outra mensagem.
- Áudio: é transcrito na hora e entra na fila como texto `[Mensagem de voz, transcrita] ...`, que a pessoa pode ler e editar. Se o bot está livre, sai na hora.
- Limites: no máximo 20 itens por conversa (429). Tamanho do texto é conferido ao pôr na fila e ao editar (413). O limite de mensagens por minuto é conferido quando o item sai: se estourar, o item fica na fila com um aviso ⏳ e sai assim que liberar. Item que não pode sair (anexo sumiu, texto longo demais) fica com erro ⚠ até ser editado ou apagado.
- Reinício do servidor: itens na fila continuam. O item sai da fila e vira mensagem no mesmo save, então nunca é enviado duas vezes; um item que ficou "enviando" vira erro (pode ter chegado ao bot), nunca é reenviado sozinho.
- API: `GET/POST /api/conversations/:id/queue`, `PATCH/DELETE /api/conversations/:id/queue/:itemId` (`{ text }`, `{ attachmentIds }` ou `{ move: "up"|"down" }`). Todas conferem o dono (404 para os outros).
- Se um turno falha, a fila segue mesmo assim (cada item que falhar mostra o erro na conversa).

## Voz

Com voz ligada **e** chave salva, o botão 🎤 aparece sempre:

- **HTTPS ou localhost** (contexto seguro): grava ao vivo com MediaRecorder (`audio/webm` no Chrome/Firefox, `audio/mp4` no Safari) e para sozinho no tempo máximo.
- **HTTP comum** (ex.: `http://100.x.y.z:porta` pelo Tailscale): o navegador não libera o microfone (`navigator.mediaDevices` não existe). O botão abre um `<input type="file" accept="audio/*" capture>`: no celular dá para gravar no app do sistema ou escolher um arquivo de áudio. Para gravar ao vivo, use HTTPS (veja "HTTPS pelo Tailscale").

Formatos aceitos: webm, ogg/oga/opus, m4a/mp4/aac, mp3, wav, flac. O servidor olha a extensão do nome do arquivo e, sem ela, o Content-Type, e manda ao provedor um nome com a extensão certa (`voz.m4a`, `voz.ogg`...), porque o provedor detecta o formato pela extensão. AAC cru vai como `.m4a` (não testado com o provedor real). 3GP/AMR (gravadores antigos de Android) são recusados com aviso: não estão na lista do `/audio/transcriptions`. Tamanho máximo: "Tamanho máx. (MB)" do painel (até 25 MB).

O servidor transcreve como o `orca-telegram-bridge`: POST multipart (`file`, `model`, `response_format=json`) com `node:https` para `/audio/transcriptions`:

- `openrouter`: `https://openrouter.ai/api/v1/audio/transcriptions`, modelo padrão `openai/whisper-large-v3`
- `openai`: `https://api.openai.com/v1/audio/transcriptions`, modelo padrão `gpt-transcribe`
- `audio.endpoint` troca a URL (outro serviço compatível ou teste).

Chave: no plugin, painel **HTTP** do bot → aba **Configuração** → seção **Mensagens de voz** → campo **Chave de transcrição** → botão **Salvar chave** (vai para os secrets do plugin, chave `audioKey.<id do bot>`). Ligue também **Aceitar áudio** e clique **Salvar**. A chave do `orca-telegram-bridge` (`voiceKey.<bridge>`) fica nos secrets **daquele** plugin: um plugin não lê os secrets de outro, então cole a mesma chave aqui (mesmos provedores e modelos padrão). Sem chave, o botão 🎤 não aparece. No modo avulso, uma variável de ambiente cujo **nome** está em `audio.apiKeyEnv` (ex.: `OPENROUTER_API_KEY`). A chave nunca vai para o git nem para os arquivos do bridge.

O bot recebe `[Mensagem de voz, transcrita] <texto>`. Sem chave, voz desligada ou falha: erro claro na página e **nada** vai ao bot. Timeout 60 s, máx. 25 MB. A transcrição nunca vai para o log.

## Imagens e arquivos

Na conversa (e nos itens da fila), cada imagem aparece como miniatura (72 px; 48 px na fila); clique abre a imagem inteira por cima da página. Outros arquivos mostram só ícone e nome. A página baixa a imagem de `GET /api/conversations/:id/attachments/:attId` com o cabeçalho `Authorization` (o token nunca vai na URL) e mostra por `blob:` URL, que é solta ao trocar de conversa. O servidor só entrega imagens da dona da conversa (404 para os outros), só se o arquivo está na pasta daquela conversa, só png/jpeg/gif/webp (nunca SVG), com `nosniff` e `Cache-Control: private, no-store`.

A página manda cada arquivo como bytes para `POST /api/conversations/:id/attachments` (nome no cabeçalho `X-Filename`). O servidor confere extensão (e assinatura de imagem), tamanho e salva em `<pasta do bot>/attachments/<pessoa>/<conversa>/<ts>-<rand>-<nome seguro>`. A mensagem ao bot cita os caminhos absolutos ("Imagens anexadas salvas localmente (use sua ferramenta Read...)" / "Arquivos anexados salvos localmente (nome original entre parênteses)"). Sem texto: "Por favor, abra o(s) anexo(s) acima e responda."

## HTTPS pelo Tailscale (tailnet)

Para usar só dentro da sua tailnet com HTTPS (necessário para gravar áudio ao vivo):

1. No painel admin do Tailscale, **DNS**: MagicDNS e **HTTPS Certificates** ligados (`tailscale status --json` mostra `CertDomains`).
2. O bot deve escutar em `127.0.0.1` (o padrão; o painel não tem campo de host). O `tailscale serve` só encaminha bem para `127.0.0.1`: com o bot escutando no IP `100.x` o proxy deu 502. Escolha a porta no painel (ex.: 8788).
3. Veja o que já existe e acrescente só esta porta (não apague outras entradas):

```sh
tailscale serve status
tailscale serve --bg --https=443 http://127.0.0.1:8788
```

4. "URL pública" do bot = `https://<máquina>.<tailnet>.ts.net` (sem barra no fim). Links novos usam essa URL. Links antigos continuam valendo: troque só o começo da URL, o `#t=...` é o mesmo.
5. Outro bot na mesma máquina: outra porta HTTPS, ex. `tailscale serve --bg --https=8443 http://127.0.0.1:8791`.

Com `--bg` a config fica gravada no Tailscale e volta sozinha depois de reiniciar o PC (`tailscale serve status --json` não mostra `Foreground`). O servidor não confere o cabeçalho Host, então aceita o proxy do Tailscale. Para desligar: `tailscale serve --https=443 off`.

## Expor com Cloudflare Tunnel (só documentação)

Os servidores escutam em `127.0.0.1`. Um hostname por porta de bot.

Teste rápido (URL aleatória `trycloudflare.com`):

```sh
cloudflared tunnel --url http://127.0.0.1:8791
```

Túnel nomeado, um hostname por bot (`~/.cloudflared/config.yml`):

```yaml
tunnel: orca-http-bridge
credentials-file: /caminho/para/<tunnel-id>.json
ingress:
  - hostname: babyshark.exemplo.com
    service: http://127.0.0.1:8791
  - hostname: outro.exemplo.com
    service: http://127.0.0.1:8792
  - service: http_status:404
```

```sh
cloudflared tunnel create orca-http-bridge
cloudflared tunnel route dns orca-http-bridge babyshark.exemplo.com
cloudflared tunnel route dns orca-http-bridge outro.exemplo.com
cloudflared tunnel run orca-http-bridge
```

Coloque o hostname em "URL pública" do bot: é a base dos links gerados. O túnel corta requisições em ~100 s; por isso a API é assíncrona.

## Limites e logs

- Por bot: `maxMessageChars`, `messagesPerMinute` por pessoa (mensagens ao bot, inclusive as que saem da fila; uploads e transcrições até 5× isso), fila de até 20 itens por conversa, `maxConversationsPerUser`, uma resposta por vez por conversa (o resto vai para a fila), anexos por mensagem (padrão 5), tamanho de anexo/áudio, corpo JSON ≤ 256 KB, 30 tentativas de link inválido por minuto por IP.
- `archiveAfterDays`: conversa parada há mais de N dias vai para "Arquivadas" (ainda abre e continua). `autoTitle`: título = início da 1ª mensagem.
- `/healthz` não passa por login nem limites e não vai para o log.
- Log por bot em `<pasta do bot>/logs/access.jsonl`: `t, ip, cfIp, userId, method, path, status, ms`. Nunca token, texto, transcrição ou resposta. Sem rotação.
- Cabeçalhos: CSP `default-src 'self'`, `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, API com `Cache-Control: no-store`. A página insere o texto do bot como texto (markdown básico montado com nós DOM), nunca como HTML.

## Segurança: modelo e riscos que continuam

- **O bot roda como o dono**, com as credenciais e ferramentas do agente dele. Uma pessoa de fora pode tentar prompt injection para o bot ler arquivos, rodar comandos ou usar conectores. O bridge não impede isso.
- "Memória só leitura" é **só uma instrução** no texto de cada mensagem. A proteção real é um **bot dedicado**: sem conectores, sem `bot tools`, home só com SOUL.md/MEMORY.md/memory/, de preferência num usuário de SO separado e sem `gh`/tokens logados. Hoje o Orca não tem sandbox por bot.
- Anexos ficam no disco do dono, e o bot é convidado a abri-los. Arquivos maliciosos (ex.: PDF) são lidos pelas ferramentas do agente.
- Todos os chats do bridge aparecem na lista de chats do bot no Orca (título `http-bridge: hb-<conversa>`), misturados com os do dono — mais um motivo para usar um bot dedicado.
- Quem tem o link é a pessoa. Link vazado = acesso até revogar. O token fica no histórico/favoritos do navegador e no `sessionStorage` da aba.
- O servidor escuta só em `127.0.0.1`; a exposição é pelo túnel (Cloudflare ou `tailscale serve`). Não há TLS próprio (o túnel cuida disso).

## Limitações conhecidas

- Sem streaming: a resposta aparece quando o turno acaba (10–60 s típico).
- A CLI não tem arquivar/apagar chat. Se um chat foi fechado no Orca, enviar falha com aviso para começar uma nova conversa (não testado contra um chat fechado de verdade).
- Achar o chat novo depende de comparar listas (o `--chat new` não devolve o id).
- Painel: o bot aberto é achado comparando o nome do workspace focado com `orca bot list`; se não bater, escolha o bot na lista do painel.
- Transcrição real não testada (sem chave nesta máquina); testada só contra um endpoint falso local.
- Não há UI para apagar conversas nem rotação de log.

## Testes

```sh
node --test "tests/*.test.ts"   # núcleo: auth, isolamento, limites, anexos, imagens, áudio e formatos (endpoint falso), fila, spawn sem shell
orca plugin test .              # o mesmo + worker e painel do plugin (orca/testing)
orca plugin check .             # desenha o painel
```
