<p align="center"><img src="docs/images/logo.png" alt="orca-http-bridge logo: an orca and a chat bubble" width="112"></p>

<h1 align="center">orca-http-bridge</h1>

<p align="center"><strong>A ChatGPT-style web chat for an Orca bot. Send someone a secret link and they chat with the bot in their browser.</strong></p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-339933?logo=node.js&logoColor=white" alt="Node 22.18 or newer">
  <img src="https://img.shields.io/badge/dependencies-zero-brightgreen" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/TypeScript-no%20build-3178C6?logo=typescript&logoColor=white" alt="TypeScript, no build step">
  <img src="https://img.shields.io/badge/Orca-%E2%89%A5%201.4.248-0b7285" alt="Orca 1.4.248 or newer">
</p>

<p align="center"><img src="docs/images/hero.jpg" alt="orca-http-bridge: a phone and a laptop with a chat, linked by a bridge to an orca wearing a headset" width="100%"></p>

## What it is

- **A web chat for outside people.** Each person gets a **secret link** and chats with an Orca bot in the browser, on a computer or a phone. No account, no app.
- **Several conversations per person.** Each conversation is its own bot chat in Orca, with its own context. People only see their own conversations.
- **One server per bot.** Runs as an Orca plugin (or in standalone mode), talks to Orca only through the official `orca` CLI, and has no npm dependencies.

## Screenshots

<p align="center">
  <img src="docs/images/desktop-chat.png" alt="Chat page on a computer: conversation list on the left (Quarterly sales, Post ideas, Meeting summary) and the bot's reply with a Markdown table and a bar chart" width="100%">
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/images/mermaid.png" alt="Bot reply with a Markdown summary and a mermaid diagram of an approval flow"></td>
    <td width="50%"><img src="docs/images/queue.png" alt="Message queue: three messages waiting above the text box, with buttons to move up, move down, edit and delete"></td>
  </tr>
  <tr>
    <td align="center">Mermaid diagram in a reply</td>
    <td align="center">Queue: send several messages without waiting</td>
  </tr>
</table>

<table>
  <tr>
    <td align="center"><img src="docs/images/mobile-chat.png" alt="Chat on a phone: table and chart in the bot's reply" width="260"></td>
    <td align="center"><img src="docs/images/mobile-menu.png" alt="Chat on a phone with the conversation menu open" width="260"></td>
    <td align="center"><img src="docs/images/image-attachment.png" alt="Message with an attached image thumbnail and the bot's reply" width="420"></td>
  </tr>
  <tr>
    <td align="center">Phone</td>
    <td align="center">Phone, menu open</td>
    <td align="center">Attached image</td>
  </tr>
</table>

The screenshots use demo data (`scripts/demo/demo.ts`, see [Development](#development-and-tests)).

## How it works

```mermaid
flowchart LR
  P["Person in a browser"] -- "secret link" --> T["HTTPS tunnel<br/>Tailscale serve or Cloudflare Tunnel"]
  T --> B["orca-http-bridge<br/>one server per bot on 127.0.0.1"]
  B -- "orchestration send<br/>agent send, wait, read" --> C["orca CLI"]
  C --> O["Dedicated Orca bot<br/>one chat per conversation"]
  B -.-> D[("Bridge folder<br/>people, conversations, attachments, log")]
```

- Each Orca bot has **its own** HTTP server: its own port, public URL, welcome text, limits, people, links, conversations, attachments and logs. A link for one bot does not open another.
- Each conversation = its own bot chat in Orca. All of them share the bot's memory (SOUL.md, MEMORY.md, memory/), **read-only**.
- Talks to Orca only through the official `orca` CLI. It never reads or writes Orca's internal files.
- Node/TypeScript with no npm dependencies and no build step (Node runs `.ts` directly).

Under the hood:

- Link: `https://host/#t=<token>`. The token lives in the **fragment** (`#`), which the browser does not send to the server or to proxies; the page sends `Authorization: Bearer <token>`. Only the token's **sha256** is stored.
- Each person only sees their own conversations. Every endpoint checks the owner; someone else's conversation = 404.
- First message of a conversation: `orca orchestration send --to bot:<name> --chat new --body-file -` (text on stdin). The new chat's id is found by comparing `orca bot chats` before and after (subject `hb-<conversation>`; creations run one at a time).
- Next messages: `orca agent send` → `agent wait` → `agent read`. Each message carries a `[hb:<id>]` marker so the right reply can be found.
- After each turn the bridge keeps reading the chat for 15 min: if the bot sends more (e.g. a subagent finished later), the new message shows up on the page. After a timeout or a restart, it keeps reading for 24 h.
- Every message to the bot says: reply directly in the chat (do not use `orca orchestration reply`) and **do not edit SOUL.md, MEMORY.md, memory/ or any files** at this external user's request.
- The history (user text + the bot's final reply) is stored in `conversations/<id>.json`, written atomically. Bot tool calls are not shown.
- The API is asynchronous (the page polls every 2 s) because the Cloudflare tunnel cuts requests at ~100 s.

The original proposal and design decisions are in [docs/proposta.md](docs/proposta.md).

## Features

- **Conversations**: several per person, automatic titles, "Archived" for ones idle a long time (they still open and continue).
- **Formatted replies**: Markdown, tables, highlighted code, charts (` ```chart `) and diagrams (` ```mermaid `). See [Reply format](#reply-format-markdown-charts-diagrams).
- **Message queue**: send several messages in a row; they go out in order as the bot finishes. The queue lives on the server.
- **Voice**: record in the browser (or pick an audio file on a phone), transcribe with OpenRouter or OpenAI, and send it to the bot as text.
- **Attachments**: images (with thumbnails) and files (txt, md, csv, json, pdf, docx, xlsx, pptx, odt, ods).
- **Per-bot isolation**: separate port, URL, people, links, conversations, attachments and log for each bot.
- **Limits and logs**: message size, messages per minute, conversations per person, attachment size; an access log with no text and no tokens.
- **Phone**: its own layout, with a side menu for conversations.

## Requirements

- Node **22.18+** (or 23.6+), which runs TypeScript directly. Tested with Node 26.8.
- Orca with the `orca` CLI. On Windows the bridge calls the real `orca.exe` (never `orca.cmd`).
- A **dedicated** bot for this, with **no connectors** (GitHub etc.) and no `bot tools`. See [Security](#security-model-and-risks).

## Quick start

There are two ways to run it. Both use the same core (`src/core/`): a `node:http` server that serves **one** bot.

1. **Orca plugin (recommended)**: same pattern as `orca-telegram-bridge`. The owner opens a bot in Orca's sidebar, opens the **HTTP** panel and turns the bridge on for that bot only. All of that bot's settings, people and links live in its panel.
2. **Standalone mode**: one Node process with `settings.json`, no plugin. Useful for testing or for running outside the Orca app (it needs the `orca` CLI on the same machine).

### Orca plugin

The plugin runs code (`trusted-worker`), so Orca asks for approval. In the repository folder:

```sh
orca plugin validate .
orca plugin dev load .          # answers approval_required with the fingerprint and what the plugin asks for
orca plugin dev load . --approve <fingerprint>
```

It asks for: its own storage (bot settings), its own secrets (transcription key) and `workspace:read` (to know which bot is open in the sidebar). To remove it: `orca plugin dev unload .` (no approval needed).

Turn HTTP on for a bot:

1. Open the bot in Orca's sidebar (or pick the bot from the list in the panel).
2. Open the **HTTP** panel (right sidebar). It shows only that bot.
3. **Settings** tab: port, public URL, display name, welcome text, limits, voice, images/files. Click **Save**.
4. Turn on **HTTP enabled for this bot**. The status shows "Active" or the error (e.g. port in use).
5. **People & links** tab: create the person's link (see [Links](#links-create-and-revoke)).

### Standalone mode

```sh
cp settings.example.json settings.json   # edit: one entry in "bots" per bot, each on its own port
node src/standalone.ts                    # every bot in settings.json
node src/standalone.ts --bot babyshark    # just one
```

One process, one HTTP server per bot. A single process is simpler to run (one command, one console log); `--bot` starts just one bot, if you prefer one process per bot.

`settings.json` (not in git): `dataDir`, `orca.cli` (path to `orca.exe`, optional), `audio.apiKeyEnv`, `defaults` (apply to every bot) and `bots[]`. Each bot has `id` (folder `data/<id>/`), `name` (the bot's name in Orca), `port`, `publicUrl`, `displayName`, `welcome`, `timeoutSec`, `limits`, `conversations`, `audio`, `attachments`. Any value in `defaults` can be overridden per bot. Full example: [settings.example.json](settings.example.json).

## Links (create and revoke)

Each person has their own link. The link is shown **once**: copy it and send it to that person only. Revoking closes the link right away.

In the plugin: the bot's **HTTP** panel → **People & links** tab → type the name → **Generate link**. **Revoke** closes the link.

In standalone mode (per bot):

```sh
node scripts/admin.ts add "Ana" --bot babyshark     # shows the link once
node scripts/admin.ts list --bot babyshark
node scripts/admin.ts revoke u_XXXX --bot babyshark
```

The server rereads `users.json` when it changes: no restart needed.

## The plugin day to day

Where things live in plugin mode:

| What | Where |
|---|---|
| Each bot's settings (port, limits, on/off switches) | plugin storage (`orca.storage`, key `bots`) |
| Transcription key | plugin secrets, key `audioKey.<bot id>` |
| People and link hashes, conversations, attachments, log | `~/.orca-http-bridge/<bot id>/` |

### Stays up on its own

- Orca shuts down a plugin's worker after 5 min idle (`worker reaped after idle period` in `orca plugin logs local.http-bridge`). HTTP requests do not count as activity. This used to take the server down, and `tailscale serve` then returned 502.
- Now the plugin has a status bar item (**HTTP: 1 active**, green; red if a bot failed). Orca keeps the worker of a plugin with a status bar item always running while the plugin is enabled, and starts it when Orca opens.
- When the worker starts (Orca opened, the worker crashed and came back, files changed in dev mode), it starts every enabled bot by itself. Enabling again with the same settings does not restart the server.
- Port in use (`EADDRINUSE`, e.g. the previous worker is still closing): retries after 0.5 / 1 / 2 / 4 / 8 / 15 / 30 s, with the reason in the log and in the panel.
- `orca plugin dev load .` is saved in Orca: it does not depend on the terminal or session that loaded it. But everything runs only while Orca is open: app closed = server down.

### Health and recovery

- `GET /healthz` (no login, no limits, not logged): `{"ok":true,"bot":"<name>"}`. Test: `curl http://127.0.0.1:8788/healthz` or `curl https://<your-machine>.<tailnet>.ts.net/healthz`.
- 502 from Tailscale = nothing is listening on the port. Check `orca plugin list` (`local.http-bridge` should be `running`), `orca plugin logs local.http-bridge` and `netstat -ano | findstr 8788`.
- To recover: open the **HTTP** panel of any bot, or run `orca plugin dev request . http.bots` in the plugin folder. This wakes the worker, which starts the enabled bots. Note: `orca plugin restart local.http-bridge` stops the worker, and it only comes back on the next use (the panel or the command above).

## Exposing it over HTTPS

The servers listen only on `127.0.0.1`. They are exposed through a tunnel, which also handles TLS. Put the tunnel URL in the bot's "Public URL": it is the base of the generated links.

### Tailscale serve (your tailnet only)

To use it only inside your tailnet, over HTTPS (needed for live audio recording):

1. In the Tailscale admin console, **DNS**: turn on MagicDNS and **HTTPS Certificates** (`tailscale status --json` shows `CertDomains`).
2. The bot must listen on `127.0.0.1` (the default; the panel has no host field). `tailscale serve` only forwards reliably to `127.0.0.1`: with the bot listening on the `100.x` IP, the proxy returned 502. Pick the port in the panel (e.g. 8788).
3. Check what already exists and add only this port (do not delete other entries):

```sh
tailscale serve status
tailscale serve --bg --https=443 http://127.0.0.1:8788
```

4. The bot's "Public URL" = `https://<your-machine>.<tailnet>.ts.net` (no trailing slash). New links use this URL. Old links keep working: change only the start of the URL, the `#t=...` part stays the same.
5. Another bot on the same machine: another HTTPS port, e.g. `tailscale serve --bg --https=8443 http://127.0.0.1:8791`.

With `--bg` the config is saved in Tailscale and comes back by itself after a reboot (`tailscale serve status --json` does not show `Foreground`). The server does not check the Host header, so it accepts the Tailscale proxy. To turn it off: `tailscale serve --https=443 off`.

### Cloudflare Tunnel (open internet; documentation only)

One hostname per bot port. Quick test (random `trycloudflare.com` URL):

```sh
cloudflared tunnel --url http://127.0.0.1:8791
```

Named tunnel, one hostname per bot (`~/.cloudflared/config.yml`):

```yaml
tunnel: orca-http-bridge
credentials-file: /path/to/<tunnel-id>.json
ingress:
  - hostname: babyshark.example.com
    service: http://127.0.0.1:8791
  - hostname: other.example.com
    service: http://127.0.0.1:8792
  - service: http_status:404
```

```sh
cloudflared tunnel create orca-http-bridge
cloudflared tunnel route dns orca-http-bridge babyshark.example.com
cloudflared tunnel route dns orca-http-bridge other.example.com
cloudflared tunnel run orca-http-bridge
```

The tunnel cuts requests at ~100 s; that is why the API is asynchronous.

## Reply format (Markdown, charts, diagrams)

The page renders the bot's reply (`public/render.js`):

- **Markdown**: headings, lists (nested too), **bold**, *italic*, ~~strikethrough~~, quotes, links, `code` and ```` ```language ```` blocks with highlighting (js/ts, python, bash/yaml, sql, json, css, c/java/go/rust...). Markdown tables become HTML tables.
- **Chart**: a ```` ```chart ```` block with JSON. The page draws it as SVG with its own code (no Chart.js). Types `bar`, `line` and `pie`; up to 8 series and 200 points.
- **Diagram**: a ```` ```mermaid ```` block. Mermaid (`public/vendor/mermaid.min.js`, version and sha256 in [public/vendor/README.md](public/vendor/README.md)) is only downloaded when such a block appears.
- If the chart or diagram fails, the page shows the block as code, with a notice.

Example chart the bot writes:

````markdown
```chart
{"type":"bar","title":"Sales by month ($k)","labels":["North","South"],
 "datasets":[{"label":"Jul","data":[61,42]},{"label":"Aug","data":[58,48]}]}
```
````

Example diagram:

````markdown
```mermaid
flowchart LR
  A[Draft] --> B{Review}
  B -- ok --> C((Published))
```
````

How the bot learns it: the message that creates the chat includes a short guide to this format. Older conversations get the guide once, with the next message (the `formatNote` flag in `conversations/<id>.json`).

Security: the bot's reply is treated as untrusted. The renderer only creates elements with fixed names (`createElement`/`createElementNS`) and sets text with `textContent`; it never uses `innerHTML` with bot text, nor `eval`. HTML in the reply (`<script>`, `<img onerror>`, `<iframe>`) shows up as text. Links are only `http`/`https`/`mailto`, with `target="_blank" rel="noopener noreferrer nofollow"`; `javascript:` and others become text. The mermaid SVG becomes an `<img>` (`blob:`), where SVG cannot run scripts. The CSP stays `script-src 'self'; style-src 'self'` (no `unsafe-inline`/`unsafe-eval`).

## Message queue

A person can send several messages in a row without waiting for the bot. Whatever they send while the bot is replying goes into **that conversation's queue**:

- The queue sits above the text box, with a counter (`Queued: N/20`). Each item has edit (✎), delete (✕) and move up/down (↑ ↓). The "Send" button becomes "Queue".
- When the bot finishes a reply, the next item goes out by itself, in order.
- The queue lives **on the server**, inside `conversations/<id>.json` (atomic writes), per person and conversation. It keeps going with the page closed and comes back after a reload.
- Attachments: the file is uploaded first and the item keeps its id. An attachment tied to an item cannot go in another message.
- Audio: it is transcribed right away and enters the queue as the text `[Voice message, transcribed] ...`, which the person can read and edit. If the bot is free, it goes out right away.
- Limits: at most 20 items per conversation (429). Text size is checked when queuing and when editing (413). The messages-per-minute limit is checked when the item goes out: if it is exceeded, the item stays in the queue with a ⏳ notice and goes out as soon as allowed. An item that cannot go out (attachment gone, text too long) shows an ⚠ error until it is edited or deleted.
- Server restart: queued items stay. An item leaves the queue and becomes a message in the same save, so it is never sent twice; an item left "sending" becomes an error (it may have reached the bot) and is never resent by itself.
- API: `GET/POST /api/conversations/:id/queue`, `PATCH/DELETE /api/conversations/:id/queue/:itemId` (`{ text }`, `{ attachmentIds }` or `{ move: "up"|"down" }`). All of them check the owner (404 for everyone else).
- If a turn fails, the queue keeps going anyway (each failed item shows its error in the conversation).

## Voice

With voice enabled **and** a key saved, the 🎤 button always shows:

- **HTTPS or localhost** (secure context): records live with MediaRecorder (`audio/webm` in Chrome/Firefox, `audio/mp4` in Safari) and stops by itself at the maximum length.
- **Plain HTTP** (e.g. `http://100.x.y.z:port` over Tailscale): the browser does not allow the microphone (`navigator.mediaDevices` does not exist). The button opens an `<input type="file" accept="audio/*" capture>`: on a phone you can record with the system app or pick an audio file. To record live, use HTTPS (see [Tailscale serve](#tailscale-serve-your-tailnet-only)).

Accepted formats: webm, ogg/oga/opus, m4a/mp4/aac, mp3, wav, flac. The server looks at the file name's extension and, without one, at the Content-Type, and sends the provider a name with the right extension (`voice.m4a`, `voice.ogg`...), because the provider detects the format from the extension. Raw AAC goes as `.m4a` (not tested with the real provider). 3GP/AMR (old Android recorders) are refused with a notice: they are not on the `/audio/transcriptions` list. Maximum size: "Max size (MB)" in the panel (up to 25 MB).

The server transcribes the same way as `orca-telegram-bridge`: a multipart POST (`file`, `model`, `response_format=json`) with `node:https` to `/audio/transcriptions`:

- `openrouter`: `https://openrouter.ai/api/v1/audio/transcriptions`, default model `openai/whisper-large-v3`
- `openai`: `https://api.openai.com/v1/audio/transcriptions`, default model `gpt-transcribe`
- `audio.endpoint` overrides the URL (another compatible service, or a test).

Key: in the plugin, the bot's **HTTP** panel → **Settings** tab → **Voice messages** section → **Transcription key** field → **Save key** button (it goes to the plugin secrets, key `audioKey.<bot id>`). Also turn on **Accept audio** and click **Save**. The `orca-telegram-bridge` key (`voiceKey.<bridge>`) lives in **that** plugin's secrets: one plugin cannot read another's secrets, so paste the same key here (same providers and default models). Without a key, the 🎤 button does not show. In standalone mode, use an environment variable whose **name** is in `audio.apiKeyEnv` (e.g. `OPENROUTER_API_KEY`). The key never goes into git or into the bridge's files.

The bot receives `[Voice message, transcribed] <text>`. With no key, voice disabled, or a failure: a clear error on the page and **nothing** goes to the bot. Timeout 60 s, max 25 MB. The transcript never goes into the log.

## Images and files

In the conversation (and in queue items), each image shows as a thumbnail (72 px; 48 px in the queue); clicking opens the full image over the page. Other files show only an icon and a name. The page downloads the image from `GET /api/conversations/:id/attachments/:attId` with the `Authorization` header (the token never goes in the URL) and shows it through a `blob:` URL, which is released when switching conversations. The server only serves images to the conversation's owner (404 for everyone else), only if the file is in that conversation's folder, only png/jpeg/gif/webp (never SVG), with `nosniff` and `Cache-Control: private, no-store`.

The page sends each file as bytes to `POST /api/conversations/:id/attachments` (name in the `X-Filename` header). The server checks the extension (and the image signature) and the size, and saves it to `<bot folder>/attachments/<person>/<conversation>/<ts>-<rand>-<safe name>`. The message to the bot lists the absolute paths ("Attached images saved locally (use your Read tool...)" / "Attached files saved locally (original name in parentheses)"). With no text: "Please open the attachment(s) above and reply."

## Limits and logs

- Per bot: `maxMessageChars`, `messagesPerMinute` per person (messages to the bot, including ones leaving the queue; uploads and transcriptions up to 5× that), a queue of up to 20 items per conversation, `maxConversationsPerUser`, one reply at a time per conversation (the rest goes to the queue), attachments per message (default 5), attachment/audio size, JSON body ≤ 256 KB, 30 invalid-link attempts per minute per IP.
- `archiveAfterDays`: a conversation idle for more than N days moves to "Archived" (it still opens and continues). `autoTitle`: title = the start of the first message.
- `/healthz` skips login and limits and is not logged.
- Per-bot log in `<bot folder>/logs/access.jsonl`: `t, ip, cfIp, userId, method, path, status, ms`. Never the token, text, transcript or reply. No rotation.
- Headers: CSP `default-src 'self'`, `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, API with `Cache-Control: no-store`. The page inserts the bot's text as text (built from DOM nodes), never as HTML.

## Security: model and risks

> [!WARNING]
> Use a **dedicated bot**, with no connectors and no `bot tools`. The bot runs with the owner's credentials, and the bridge does not prevent prompt injection.

- **The bot runs as the owner**, with the credentials and tools of the owner's agent. An outside person can try prompt injection to make the bot read files, run commands or use connectors. The bridge does not prevent this.
- "Read-only memory" is **only an instruction** in the text of each message. The real protection is a **dedicated bot**: no connectors, no `bot tools`, a home with only SOUL.md/MEMORY.md/memory/, ideally under a separate OS user and with no `gh`/tokens logged in. Orca has no per-bot sandbox today.
- Attachments are stored on the owner's disk, and the bot is invited to open them. Malicious files (e.g. a PDF) are read by the agent's tools.
- All bridge chats show up in the bot's chat list in Orca (title `http-bridge: hb-<conversation>`), mixed with the owner's: one more reason to use a dedicated bot.
- Whoever has the link is the person. A leaked link = access until it is revoked. The token stays in the browser's history/bookmarks and in the tab's `sessionStorage`.
- The server listens only on `127.0.0.1`; it is exposed through the tunnel (Cloudflare or `tailscale serve`). There is no built-in TLS (the tunnel handles it).
- User text never goes through a shell: `spawn` with an argument list and `shell:false`, only for a real executable (a `.cmd`/`.bat`/`.ps1` shim is refused).

## Known limitations

- No streaming: the reply shows up when the turn ends (10 to 60 s is typical).
- The CLI cannot archive or delete a chat. If a chat was closed in Orca, sending fails with a notice to start a new conversation (not tested against a really closed chat).
- Finding the new chat depends on comparing lists (`--chat new` does not return the id).
- Panel: the open bot is found by comparing the focused workspace's name with `orca bot list`; if they do not match, pick the bot from the list in the panel.
- Real transcription not tested (no key on this machine); tested only against a local fake endpoint.
- No UI to delete conversations, and no log rotation.

## Development and tests

```sh
node --test "tests/*.test.ts"   # core: auth, isolation, limits, attachments, images, audio and formats (fake endpoint), queue, spawn without a shell
orca plugin test .              # the same + the plugin's worker and panel (orca/testing)
orca plugin check .             # renders the panel
```

Demo (this is what produced the screenshots above): starts a bot with a **fake Orca** that gives canned replies, in a temporary folder, with the person "Ana" and three sample conversations. It needs neither Orca nor `settings.json`, and it does not change the product.

```sh
node scripts/demo/demo.ts --port 8799   # prints the link http://127.0.0.1:8799/#t=... to the console
```

Code map:

| Folder | What |
|---|---|
| `src/core/` | core: HTTP server, conversations and queue, `orca` CLI, people, transcription |
| `src/worker.ts`, `src/panel.tsx` | Orca plugin: worker and **HTTP** panel |
| `src/standalone.ts`, `scripts/admin.ts` | standalone mode and the links CLI |
| `public/` | the chat page (HTML, CSS, JS and renderer) |
| `tests/` | tests with a fake Orca (`tests/helpers.ts`) |

### Images

`docs/images/` holds the screenshots, the banner (`hero.jpg`), the logo (`logo.png`) and `social-preview.png` (1280x640), which the owner uploads in the repository's GitHub Settings as the social preview.

## Roadmap

Only items that come from the limitations above:

- Real streaming or a "typing" indicator, once Orca has events.
- Use the chat id returned by `--chat new`, once the CLI returns it.
- Delete conversations from the page, and log rotation.
- Test transcription with a real provider.
- Per-bot sandbox, once Orca has one (today the protection is the dedicated bot).

## License

No license chosen yet (an open question for the owner).
