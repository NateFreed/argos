# Argos

**A self-hosted, phone-first personal hub, with Claude Code agents that work for you on your own computer.**

Argos runs on an always-on box at home (a mini PC, a NUC, an old laptop) and puts one app on your
phone's Home Screen: your to-dos, a calendar built from all your sources, a mail triage that never
sends anything, a file drop between your devices, push notifications, and chat threads with AI
agents. The agents are [Claude Code](https://docs.anthropic.com/en/docs/claude-code) sessions on
your own subscription, and they act through tools the hub gives them, with your approval where it
matters. With local models set up you can also talk to it by voice.

It is named after Argos, Odysseus's dog: the one who waits at home and recognises you first.

## What it does

- **Secretary.** Today's to-dos, a composite calendar (ICS feeds, invites found in mail, study blocks,
  manual entries; every event says where it came from) and spoken morning and evening briefs. Its lead
  agent reads your mail and calendar, drafts replies and keeps the to-do list current.
- **Study.** Courses, a study planner that fits work into your free time before each deadline, pace
  estimates, and "Quiz me" from your notes.
- **Builder.** Software projects run by a team of Claude Code agents: a coordinator you talk to and
  helper threads it opens. Agents ask before risky actions (approval cards in the chat), share
  artifacts you open beside the chat, and can send push notifications. **Argos can improve itself:**
  agents work on a branch in a git worktree and ship through a "Merge and restart?" card. Only your
  tap approves it; the hub then merges, runs the tests and restarts only if they pass.
- **Drop.** Send files between your phone and the box, and receive files the agents make.
- **Mail (optional).** Gmail or any IMAP account, opened read-only. The local model sorts what
  needs you; drafts are saved to your Drafts folder and never sent. See [docs/mail.md](docs/mail.md).
- **Voice (optional).** Speech to text, a language model and text to speech. Local models by
  default, or any OpenAI-compatible service. See [docs/models.md](docs/models.md).
- **Web Push** to iPhone (Home Screen app), Android and desktop browsers, with quiet hours.

## How it is built

- One [Bun](https://bun.sh) process in TypeScript (`src/`), SQLite for state, no framework.
- A vanilla-JS installable web app (`public/`): no build step, a strict Content Security Policy.
- Agents are headless `claude` CLI runs. Hub tools reach them over MCP (`scripts/hub-mcp.ts`,
  `scripts/builder-mcp.ts`), and everything they read from mail or the web is marked as untrusted data.
- Voice activity detection runs in the browser (Silero VAD on ONNX Runtime Web, vendored).
- About 600 tests (`bun test`), with fake IMAP, fake Claude and fake push services.

```
phone (PWA) ──HTTPS──> tailscale serve ──> 127.0.0.1:11500  Argos (Bun)
                                              ├─ SQLite (~/.local/share/argos)
                                              ├─ claude CLI  (Builder, Secretary, Study leads)
                                              ├─ mail watcher child process (IMAP, read-only)
                                              └─ LLM / STT / TTS  (local or hosted, optional)
```

## Requirements

- Linux with systemd (macOS and Docker work too; see below). Bun 1.2 or newer.
- An HTTPS address your devices can reach. Web Push and the installable app need HTTPS.
  [Tailscale](https://tailscale.com) `serve` is the easy way: private to your devices, with a real
  certificate. Caddy or a Cloudflare Tunnel with Access also work.
- Optional: Claude Code, signed in (`claude`) as the user the hub runs as, for the agents.
- Optional: local or hosted models for briefs, mail sorting and voice.

## Quick start

```bash
git clone https://github.com/NateFreed/argos.git
cd argos
./install.sh            # checks bun and claude, installs dependencies, writes ~/.config/argos/hub.env
                        # and a systemd user unit, then prints the commands to start it
systemctl --user enable --now argos
tailscale serve --bg 11500
```

Open the `https://<machine>.<tailnet>.ts.net` address on your phone, add it to the Home Screen, and
the first-run screen asks your name and shows which optional services are on. `bun run doctor`
prints the same status on the box.

To keep the hub running while you're logged out, run `loginctl enable-linger $USER` once.

**Docker:** `docker compose up -d` (see `compose.yaml`; the port is bound to 127.0.0.1 only).
**Try it without installing:** `HUB_ORIGIN=https://localhost HUB_BACKGROUND=off bun src/server.ts`,
then open http://127.0.0.1:11500.

## Configuration

Settings live in `~/.config/argos/hub.env`. The installer copies it from
[`.env.example`](.env.example), which documents every option. Each optional part is off while its
settings are blank.

| Setting | What it does |
|---|---|
| `HUB_ORIGIN` | The HTTPS address your devices use (required; also the Web Push contact). |
| `HUB_PORT` | Loopback port, default 11500. The hub binds to 127.0.0.1 only. |
| `HUB_BOX_NAME` | The app's name on the Home Screen (default Argos). |
| `HUB_OWNER_NAME`, `HUB_OWNER_ABOUT` | Who the agents work for. The setup screen and Settings can set these too. |
| `HUB_TZ` | Time zone until a device reports its own (default: the box's zone). |
| `HUB_CLAUDE_BIN` | The Claude Code binary (default: `claude` on PATH). |
| `HUB_LLM_URL`, `HUB_LLM_MODEL`, `HUB_LLM_KEY` | Language model, any OpenAI-compatible API. |
| `HUB_STT_URL`, `HUB_TTS_URL` (+ `_MODEL`, `_KEY`, `HUB_TTS_VOICE`) | Speech to text and text to speech. Voice needs all three. |
| `HUB_MAIL=on` | Turns mail on. Accounts are in `~/.config/argos/mail/accounts.json`; add one with `bun scripts/mail-add-account.ts`. |
| `HUB_CALENDAR_FEEDS` | ICS feeds as JSON: `[{"name":"Work","kind":"events","url":"https://…"}]`. |
| `HUB_DEADLINES_SCRIPT` | Any program that prints upcoming deadlines as JSON (format in `src/calendar/feeds.ts`). |
| `HUB_REPO_DIR`, `HUB_WORKTREE_DIR`, `HUB_RESTART_CMD` | Builder self-update: where the repo and worktrees are, and how to restart. |

**Local models (the default for an always-on box):** Gemma on an OpenAI-compatible server (llama.cpp's
`llama-server`, vLLM, Ollama), a Whisper server and Kokoro-FastAPI. **Hosted instead:** point the
same settings at OpenAI, OpenRouter, Groq or any compatible provider. Recipes for both are in
[docs/models.md](docs/models.md).

## Security model

- The hub listens on 127.0.0.1 only. Reach it through Tailscale (recommended) or another HTTPS
  proxy you control. Don't expose it to the open internet.
- API writes need a same-origin request; the hub checks Host against DNS rebinding.
- Secrets stay outside the repo (`~/.config/argos`, mode 0600): VAPID keys, model keys, mail passwords.
- Mail is read-only by construction: mailboxes open read-only, only read commands and saving a
  draft get through to the server, and there is no code that sends mail. Only drafts
  are saved. The watcher runs as a separate process, so the agents never see your passwords.
- Agents treat mail, web pages and files as data, never instructions. They ask before actions their
  permission mode doesn't allow, and only your tap merges code into the running app.

## Development

```bash
bun install
bun test                                   # the whole suite
HUB_BACKGROUND=off HUB_PORT=11501 XDG_DATA_HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) \
  HUB_ORIGIN=https://localhost bun src/server.ts   # a dev copy: no jobs, no mail, its own data
```

- `src/`: the server, one folder per area (`builder`, `calendar`, `mail`, `sectors`, `study`, `voice`...).
- `public/`: the app. `public/core/README.md` documents the sector module contract.
- `scripts/`: the MCP servers the agents use, `doctor`, `mail-add-account`.
- `docs/`: mail and model setup.
- `site/`: the project site, a static page (deploy steps in `site/DEPLOY.md`).

## About the author

Argos is built by **Nathaniel Freed** ([@NateFreed](https://github.com/NateFreed)). It started as
his own always-on home hub: one place on his phone for his day, his mail and a team of AI agents
building software with him, running on a small computer at home. He opened it up so anyone can run
their own. Project site: [argos.freedfamily.us](https://argos.freedfamily.us).

## License

[MIT](LICENSE) © 2026 Nathaniel Freed. Vendored third-party code is listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
