# HTTP bridge for an Orca bot — proposal (item 141)

## 1. How orca-telegram-bridge works
- It is a TypeScript Orca plugin (`trusted-worker`, `src/worker.ts`). It runs inside Orca. It uses no npm dependencies.
- Input: Telegram long polling with `getUpdates` (25s). One serial queue per chat.
- Sending to Orca: runs the CLI as a subprocess: `orca orchestration send --from plugin:telegram-bridge --to bot:<name> --chat <id|new> --type handoff --body-file - --json` (`orca-bridge.ts:517`).
- Reply: with `--chat new`, it compares `bot chats` before and after to find the chat id. Then it reads `agent read` every 1.5s until `done`. Default timeout 300s.
- Mapping: 1 Telegram chat = 1 Orca chat (`ChatBinding`). Open access ("Stranger" role) or an allowlist. Roles = just extra text in the prompt.
- /tasks (PR #46, already in main): lists items with `bot item list/show`. Done/Cancel go to the bot as text.

## 2. Where it works around Orca (and why)
- Reads `~/.orca/bots/*/bot.json` and `SOUL.md` directly from disk, because `orca bot list` hangs if a paired computer is offline.
- Polls the transcript and looks for a marker, because `orchestration send` did not wait for the reply.
- Finds the new chat by comparing lists, because `--chat new` does not return the id.
- Hashes the transcript to sync messages sent outside the bridge, because Orca has no event stream.
- Removes `ORCA_*` variables (`consumer_fenced` error), uses `taskkill /T` and writes files to `~/.orca-telegram-bridge/`.

## 3. What Orca already offers natively
- `orca agent send <session> <text>` returns a request id. `orca agent wait <id> --timeout ≤600` waits for the turn to end. `orca agent read` reads the text. This replaces polling. (Not tested against a bot chat.)
- `orchestration send --to bot:X --chat <id|new>`, `bot chats --json`.
- Automations with a webhook: UI only. They are one-way: the result goes to a chat/owner/channel, never back in the HTTP response.
- `orca serve --port 6768`: the CLI's own transport, not a public chat API.
- `bot tools add|rm` (MCP per bot), `bot connectors`, `bot set` (model and effort only).
- **Missing in Orca:** an HTTP chat API that returns the reply; streaming or events; the chat id from `--chat new`; a per-bot sandbox (tool/connector allowlist, read-only home, no shell). Every bot runs with the owner's credentials.

## 4. Proposed design (as native as possible)
- A small HTTP service on the Orca host. It talks to Orca only through the official CLI: `agent send` → `agent wait` → `agent read`. It never reads or writes Orca's internal files.
- API: `POST /chat {session_id, text}` → synchronous `{reply}` (waits up to ~120s). Optional: `GET /chat/stream` with SSE, only to show "thinking…" and the final reply (Orca does not stream tokens).
- HTTP session → Orca chat: on the first message it creates a chat (`orchestration send --chat new`) and stores `session_id → orca_session_id` in a local JSON file. One chat per person.
- UI: a static HTML page with a chat box (optional).
- Latency: same as the bot on Telegram, ~10–60s per reply (a full agent turn).
- Reuse from telegram-bridge: the body format (marker, role with nonce, "reply in the final message"), the `NO_REPLY` filter, the serial queue per session, the role logic.
- Feature requests for Orca: (a) `--chat new` returns the id; (b) a webhook that returns the bot's reply in the HTTP response; (c) a per-bot sandbox/allowlist. With (b), the custom service almost disappears.

## 5. Owner decisions (my recommendation in bold)
1. **Auth:** fixed token / secret link with a per-person token / login (OAuth). **Secret link per person, revocable.**
2. **Bots:** one fixed / several. **One fixed bot in v1, name in config.**
3. **Memory:** read-only / can change. **Read-only.** The owner edits SOUL.md/MEMORY.md. An outside person never writes to memory (otherwise they poison the bot for everyone).
4. **Isolation:** shared chat / one chat per conversation. **Each HTTP conversation = its own Orca chat; each person only sees their own (section 7).**
5. **Where it runs:** local + tunnel (Cloudflare Tunnel/Tailscale Funnel) / server / vortus k8s. **Local + Cloudflare Tunnel**, because the service needs the CLI and Orca on the same machine. k8s only if Orca runs there with `orca serve`.
6. **Repo:** **`drecchia/orca-http-bridge`**, new, in `~/orca/workspaces/`.
7. **Stack:** **TypeScript/Node with no dependencies**, like telegram-bridge, to reuse code. Its own process, not a plugin. A plugin does not open a public HTTP port.

## 6. Security risks
- Prompt injection: the outside person asks the bot to run `gh`, `orca`, a shell, or read files. The bot runs as the owner, with all the credentials.
- Mitigation: a **dedicated** bot just for this; no `bot tools` and no connectors; a home with only SOUL.md, MEMORY.md, memory/; the bot's `CLAUDE.md`/settings denying Bash, Write, Edit and web (allowlist only Read in the home), if the bot's agent respects it; run under a separate OS user, with no `gh` logged in and no tokens; a fixed "Stranger" role; size and rate limits per token; a log of all conversations.
- Ideal: Orca having a per-bot sandbox. Until then, the real guarantee comes from the isolated OS user, not from the prompt.

## 7. Several conversations per person (like ChatGPT)
- Model: person (token) → N conversations. Each HTTP conversation = 1 Orca chat of its own, on the same bot. All of them use the same bot home (SOUL.md, MEMORY.md, memory/), because memory belongs to the home, not the chat.
- Create: `POST /conversations` → the service runs `orca orchestration send --to bot:<name> --chat new --type handoff ...` with the first message. It gets the new chat's id (today: compare `orca bot chats --bot <name> --json` before and after, as telegram-bridge does). It names it with `orca chat rename`.
- Continue: `POST /conversations/{id}/messages` → `orca agent send <orca_session_id> <text>` + `agent wait` + `agent read`. Orca keeps the chat context; the service keeps no history.
- List: `GET /conversations` → `orca bot chats --bot <name> --json` (id, title, last question/reply), filtered by this person's ids.
- Resume/read history: `GET /conversations/{id}` → `orca agent read <orca_session_id> --json`, showing only user messages and final replies.
- The only thing outside Orca: a small JSON `token → [orca_session_id]` (who owns which chat). Without it, one person would see the others' conversations.
- Missing in Orca: (a) `--chat new` returns the chat id; (b) per-chat metadata/tags (e.g. `owner=<token>`) to filter `bot chats` without a custom table; (c) archive/delete a chat from the CLI; (d) the bot's chat list mixes the owner's chats with outsiders' — it needs a filter or a dedicated bot (recommended).
