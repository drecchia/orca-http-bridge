# Bridge HTTP para bot do Orca — proposta (item 141)

## 1. Como o orca-telegram-bridge funciona
- É um plugin TypeScript do Orca (`trusted-worker`, `src/worker.ts`). Roda dentro do Orca. Não usa dependências npm.
- Entrada: long polling do Telegram com `getUpdates` (25s). Uma fila serial por chat.
- Envio ao Orca: roda a CLI como subprocesso: `orca orchestration send --from plugin:telegram-bridge --to bot:<nome> --chat <id|new> --type handoff --body-file - --json` (`orca-bridge.ts:517`).
- Resposta: com `--chat new`, compara `bot chats` antes e depois para achar o id do chat. Depois lê `agent read` a cada 1,5s até `done`. Timeout padrão 300s.
- Mapeamento: 1 chat do Telegram = 1 chat do Orca (`ChatBinding`). Acesso aberto (papel "Stranger") ou allowlist. Papéis = só um texto extra no prompt.
- /tasks (PR #46, já em main): lista itens com `bot item list/show`. Done/Cancel vão como texto ao bot.

## 2. Onde ele contorna o Orca (e por quê)
- Lê `~/.orca/bots/*/bot.json` e `SOUL.md` direto do disco, porque `orca bot list` trava se um computador pareado está offline.
- Faz polling do transcript e procura um marcador, porque `orchestration send` não esperava a resposta.
- Acha o chat novo comparando listas, porque `--chat new` não devolve o id.
- Faz hash do transcript para sincronizar mensagens enviadas fora do bridge, porque o Orca não tem stream de eventos.
- Remove variáveis `ORCA_*` (erro `consumer_fenced`), usa `taskkill /T` e grava arquivos em `~/.orca-telegram-bridge/`.

## 3. O que o Orca já oferece nativamente
- `orca agent send <session> <texto>` dá um request id. `orca agent wait <id> --timeout ≤600` espera o turno acabar. `orca agent read` lê o texto. Isso substitui o polling. (Não testei contra chat de bot.)
- `orchestration send --to bot:X --chat <id|new>`, `bot chats --json`.
- Automations com webhook: só pela UI. São de mão única: o resultado vai para chat/owner/canal, nunca volta na resposta HTTP.
- `orca serve --port 6768`: é o transporte da própria CLI, não uma API de chat pública.
- `bot tools add|rm` (MCP por bot), `bot connectors`, `bot set` (só modelo e esforço).
- **Falta no Orca:** API HTTP de chat com resposta de volta; streaming ou eventos; id do chat no `--chat new`; sandbox por bot (allowlist de ferramentas/conectores, home só leitura, sem shell). Todo bot roda com as credenciais do dono.

## 4. Desenho proposto (o mais nativo possível)
- Um serviço HTTP pequeno no host do Orca. Ele só fala com o Orca pela CLI oficial: `agent send` → `agent wait` → `agent read`. Não lê nem grava arquivos internos do Orca.
- API: `POST /chat {session_id, text}` → `{reply}` síncrono (espera até ~120s). Opcional: `GET /chat/stream` com SSE só para mostrar "pensando…" e a resposta final (o Orca não faz streaming de tokens).
- Sessão HTTP → chat do Orca: na 1ª mensagem cria um chat (`orchestration send --chat new`), guarda `session_id → orca_session_id` num JSON local. Um chat por pessoa.
- UI: uma página HTML estática com caixa de chat (opcional).
- Latência: igual ao bot no Telegram, ~10–60s por resposta (turno completo do agente).
- Reaproveitar do telegram-bridge: o formato do corpo (marcador, papel com nonce, "responda na mensagem final"), filtro `NO_REPLY`, fila serial por sessão, a lógica de papéis.
- Pedidos de feature ao Orca: (a) `--chat new` devolver o id; (b) webhook que devolve a resposta do bot na resposta HTTP; (c) sandbox/allowlist por bot. Com (b), o serviço próprio quase some.

## 5. Decisões do dono (minha recomendação em negrito)
1. **Auth:** token fixo / link secreto com token por pessoa / login (OAuth). **Link secreto por pessoa, revogável.**
2. **Bots:** um fixo / vários. **Um bot fixo na v1, nome em config.**
3. **Memória:** só leitura / pode alterar. **Só leitura.** O dono edita SOUL.md/MEMORY.md. Pessoa externa nunca escreve na memória (senão envenena o bot para todos).
4. **Isolamento:** chat compartilhado / um chat por conversa. **Cada conversa HTTP = um chat próprio do Orca; cada pessoa só vê as suas (seção 7).**
5. **Onde roda:** local + túnel (Cloudflare Tunnel/Tailscale Funnel) / servidor / k8s vortus. **Local + Cloudflare Tunnel**, porque o serviço precisa da CLI e do Orca na mesma máquina. k8s só se o Orca rodar lá com `orca serve`.
6. **Repo:** **`drecchia/orca-http-bridge`**, novo, em `~/orca/workspaces/`.
7. **Stack:** **TypeScript/Node sem dependências**, igual ao telegram-bridge, para copiar código. Processo próprio, não plugin. Um plugin não abre porta HTTP pública.

## 6. Riscos de segurança
- Prompt injection: a pessoa externa pede ao bot para rodar `gh`, `orca`, shell, ler arquivos. O bot roda como o dono, com todas as credenciais.
- Mitigação: bot **dedicado** só para isso; sem `bot tools` e sem conectores; home só com SOUL.md, MEMORY.md, memory/; `CLAUDE.md`/settings do bot negando Bash, Write, Edit e web (allowlist só Read na home), se o agente do bot respeitar; rodar sob um usuário de SO separado, sem `gh` logado e sem tokens; papel "Stranger" fixo; limite de tamanho e taxa por token; log de todas as conversas.
- Ideal: o Orca ter sandbox por bot. Até lá, a garantia real vem do usuário de SO isolado, não do prompt.

## 7. Várias conversas por pessoa (como o ChatGPT)
- Modelo: pessoa (token) → N conversas. Cada conversa HTTP = 1 chat próprio do Orca do mesmo bot. Todas usam a mesma home do bot (SOUL.md, MEMORY.md, memory/), porque a memória é da home, não do chat.
- Criar: `POST /conversations` → o serviço roda `orca orchestration send --to bot:<nome> --chat new --type handoff ...` com a 1ª mensagem. Pega o id do chat novo (hoje: comparar `orca bot chats --bot <nome> --json` antes e depois, como o telegram-bridge faz). Dá um nome com `orca chat rename`.
- Continuar: `POST /conversations/{id}/messages` → `orca agent send <orca_session_id> <texto>` + `agent wait` + `agent read`. O Orca guarda o contexto do chat; o serviço não guarda histórico.
- Listar: `GET /conversations` → `orca bot chats --bot <nome> --json` (id, título, última pergunta/resposta), filtrado pelos ids desta pessoa.
- Retomar/ler histórico: `GET /conversations/{id}` → `orca agent read <orca_session_id> --json`, mostrando só mensagens do usuário e respostas finais.
- Única coisa fora do Orca: um JSON pequeno `token → [orca_session_id]` (quem é dono de qual chat). Sem isso, uma pessoa veria as conversas das outras.
- Falta no Orca: (a) `--chat new` devolver o id do chat; (b) metadados/tags por chat (ex.: `owner=<token>`) para filtrar em `bot chats` sem tabela própria; (c) arquivar/apagar chat pela CLI; (d) a lista de chats do bot mistura chats do dono e de externos — precisa de filtro ou de um bot dedicado (recomendado).
