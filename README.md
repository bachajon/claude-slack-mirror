# claude-slack-mirror (csm)

Drive your **local** Claude agent sessions from a **Slack agent timeline** — and pick the same session back up in your terminal with `claude --resume`. Built for Claude Code on a **third-party inference backend** (Bedrock, Vertex, Mantle, any custom gateway), where Anthropic's first-party remote control isn't available. (`csm` is the shorthand you'll see in `CSM_*` vars, `/csm`, and `csm.*.log`.)

> Status: working end to end against a live workspace — streaming timeline, approval
> gates (verified with real button taps), two-way session mirroring, Docker
> deployment, offline catch-up. Single-operator by design. PRs welcome.

**Contents:** [Features](#features) · [Why this exists](#why-this-exists) · [How it works](#how-it-works) · [Session interlock](#session-interlock-slack--desktop) · [Desktop is a sibling](#claude-code-desktop-is-a-sibling-not-a-server) · [Setup](#setup) · [Testing](#testing) · [Constraints](#constraints--open-questions)

## Features

**Timeline & approvals**
- 🧵 **Native Slack agent timeline** — real `chat.startStream`/`appendStream`/`stopStream`, not simulated `postMessage`+`update`.
- 🛠️ **Live tool-call task cards** — every tool use renders as a timeline task card that advances `in_progress → complete/error` as the call runs.
- 💭 **"Thinking" status card** — a ticking `🖥️ desktop · thinking · 12s` indicator fills the silent inference gaps, so a session driven elsewhere never looks dead.
- ✅ **Three-way approval gates** — every tool call posts an *Allow once / Always allow / Deny* Block Kit card and blocks until you tap (timeout fails closed).
- 🔒 **Command-scoped "always allow"** — approving `git status` grants `Bash(git)`, not all of `Bash`; anything with shell metacharacters stays one-time-only.

**Session model**
- 🔗 **Shared session store** — turns land in the same `<session>.jsonl` the CLI reads, so `claude --resume <id>` continues a Slack-driven session and vice versa.
- 🌐 **Any Anthropic-compatible backend** — Bedrock, Vertex, or any custom gateway, inherited from your local `claude` config (the reason this exists).
- 🚦 **Session interlock** — `end_turn`-gated protection against Slack and the desktop clobbering one shared transcript. See [Session interlock](#session-interlock-slack--desktop).
- 🔁 **Attach an existing session** — the `attach-slack` skill turns any live CLI/desktop session into a two-way Slack window (turns from either side appear; Slack replies resume it).
- 👀 **Read-only mirror mode** — tail a session into a thread with only a Slack token, no model credentials; strictly weaker than driving.
- 📜 **History backfill** — attaching replays a bounded summary of where the session left off (a window, never a multi-MB dump).

**Per-thread control**
- 🧠 **Model** — `model <name>` overrides the model for one thread.
- 🎚️ **Permission mode** — `mode <default|plan|acceptEdits|auto|dontAsk>`, with warnings where a mode weakens the gate.
- 📁 **Multi-project threads** — `project <path>` runs a new thread's sessions in a different directory.
- 🛑 **Interrupt a turn** — `stop` aborts a running turn, handled before the turn lock so it isn't queued behind the thing it cancels.
- ♻️ **Compact** — `compact` summarizes the conversation to free context.
- 📋 **Sessions picker** — `sessions` lists recent sessions with titles and ages, marking the one this thread is bound to.
- 💬 **Two command surfaces** — bare in-thread words (`help`, anchored so prose isn't swallowed) and a namespaced `/csm` slash command.

**Ops & delivery**
- 🖼️ **Image output** — images the agent writes are uploaded to the thread (capped, images only).
- 📨 **Offline catch-up** — messages that arrived while the service was down are reported on restart (reported, never auto-executed).
- 🧹 **Graceful shutdown** — SIGTERM aborts in-flight turns, denies anything blocked on a human, and finalizes open cards so nothing is left stuck in-progress.
- 👮 **Sender + approver allowlists** — who can drive, and who can tap a card, both gated and fail-closed.
- 📤 **Robust delivery** — paragraph/line/word-boundary chunking, stream rollover near Slack's ceiling, a paced+retrying send queue, and a strip-markdown fallback.
- 🚀 **launchd + 🐳 Docker deployment** — run as a macOS LaunchAgent (restart on crash, start at login) or fully sandboxed in a container.
- 🩺 **`doctor` pre-flight** — validates config, credentials, Slack scopes, and the session store before first run.

## Why this exists

Anthropic's own Remote Control (`/remote-control`) relays a local session to the Claude mobile app — but only over the first-party API (`api.anthropic.com`), not Bedrock/Vertex/Foundry. If your `claude` is pointed at Bedrock, that door is closed.

Every existing open-source Slack bridge (afk-code, claude-threads, slack-claude-agent, OpenClaw's Slack channel) predates Slack's **agent timeline** API and simulates streaming with `chat.postMessage` + repeated `chat.update`. claude-slack-mirror uses the native `chat.startStream` / `appendStream` / `stopStream` path, so tool calls render as real **timeline task cards** and approvals as **Block Kit gates**.

## How it works

```
Slack DM thread  ──►  claude-slack-mirror (Socket Mode bot)  ──►  Claude Agent SDK  ──►  ~/.claude/projects/<cwd>/<session>.jsonl
    (your phone)          thread_ts ⇄ session_id            PreToolUse gate           (the SAME file `claude --resume` reads)
```

- **Shared session store.** The Agent SDK writes to the same on-disk transcript as the Claude Code CLI. A turn you send from Slack lands in the same `<session-id>.jsonl`, so `claude --resume <id>` in that directory continues it, and vice versa.
- **Thread ⇄ session mapping.** Each Slack DM thread binds to one Claude session id (`~/.claude-slack-mirror/threads.json`).
- **Approval gates.** Every tool call routes through a `canUseTool` callback that posts an *Allow once / Always allow / Deny* card to Slack and blocks until you tap one (or a timeout auto-denies, failing closed).
- **Inference backend is inherited, not configured here.** claude-slack-mirror loads your `~/.claude/settings.json` (`settingSources: ["user","project","local"]`), so whatever backend `claude` uses, claude-slack-mirror uses too.
- **Session interlock.** Attaching Slack to a session you also drive on the desktop is safe: see [Session interlock](#session-interlock-slack--desktop).

## Session interlock (Slack ⇄ desktop)

A Claude session is a single linear JSONL transcript
(`~/.claude/projects/<encoded-cwd>/<session>.jsonl`), and it is **single-writer
by design** — there is no OS-level lock on it. Every turn (from Slack, the CLI,
or the desktop app) spawns a fresh subprocess that reads that file and appends.
So if two surfaces append *at the same time*, they clobber each other's turn.

The key realization: **two drivers only collide when both are mid-turn
simultaneously.** When the other surface is idle, Slack can safely take the next
turn — the desktop resumes the *same* session and picks up those turns the next
time the human returns. Nothing needs to be evicted or killed. So the gate is on
**activity, not presence**, and it needs two independent signals:

**1. Presence — `conflict(sessionId, "slack")`** ([`src/session/lock.ts`](./src/session/lock.ts))
Each active driver writes an advisory claim file per `(session, surface)`.
`conflict()` returns a *live* claim held by a **different** surface (e.g. the
desktop), or `null`. "Live" is decided by **PID liveness first** (is that
process still running, and is it the same process — start-time checked to defeat
PID reuse), with a generous 45-minute TTL only as a backstop. This answers *"is
another surface attached to this session at all?"* — but not whether it's
actively doing anything.

**2. Activity — `midTurn(cwd, sessionId)`** ([`src/session/mirror.ts`](./src/session/mirror.ts))
This reads the transcript to answer *"is a turn actually in flight right now?"*
— and this is where `end_turn` comes in.

### The `end_turn` signal

Every assistant message in the transcript carries a `stop_reason`. `midTurn()`
reads the last 64 KB of the JSONL, scans backward to the **last `assistant`
message**, and reads its `stop_reason`:

| Last assistant `stop_reason` | Meaning | `midTurn` |
|------------------------------|---------|-----------|
| `"end_turn"`                 | The turn finished cleanly — the model yielded the floor. | `false` (idle) |
| `"tool_use"`                 | The model stopped to call a tool — still iterating. | `true` (busy) |
| `null` / absent              | The message is still streaming — no stop reason written yet. | `true` (busy) |

Three design choices make this reliable:

- **Keyed on the last *assistant* message**, not the last line. A user prompt we
  just appended (ours, about to start) does not make the session read as
  mid-turn — otherwise Slack would deadlock against its own pending turn.
- **Fails open.** Any read error (no transcript yet, unparseable tail, I/O
  hiccup) returns `false` = "idle, allow". The interlock never wedges a turn on a
  transient failure; the worst case degrades to today's behavior, not a hang.
- **Reads only a 64 KB tail**, not the whole (often multi-MB) transcript. A
  single assistant message larger than 64 KB would read as idle — an accepted
  ceiling; widen `TAIL_BYTES` if it ever bites.

### The gate

In the Slack message handler ([`src/slack/app.ts`](./src/slack/app.ts)), before
running a turn on an attached session:

```ts
const other = conflict(resumeSessionId, "slack");
if (other && midTurn(turnCwd, resumeSessionId)) {
  // Another surface is attached AND actively mid-turn → defer.
  // "⏳ desktop is mid-turn on this session — send again once it's idle."
  return;
}
// Otherwise: the session is idle → take the next turn.
```

So Slack defers **only** when the other surface is both present *and* mid-turn.
The same `conflict() && midTurn()` pair drives the `🖥️ desktop · thinking`
status card, so while you're waiting you can see the other surface is genuinely
working.

**No eviction.** An earlier design had a `takeover` command that `SIGTERM`ed the
desktop's session process — but that popped a *"Claude Code process exited with
code 143"* dialog on the desktop and was pointless, since the desktop just
resumes the same session anyway. That kill is gone; `takeover` is now a
no-op that explains the automatic model.

**Known residual race.** If a human and Slack fire a turn within the same poll
window while the session reads idle, they can still overlap. This is accepted as
negligible for a single-operator tool — the interlock closes the common case
(one surface visibly working while you message from the other), not a
simultaneous double-send.

## Claude Code Desktop is a sibling, not a server

The "desktop" this interlock guards against is worth understanding, because it
shapes why the interlock exists at all. (Reverse-engineered from the Claude
Desktop bundle v1.26832.0, read-only — full write-up in
[`docs/desktop-internals.md`](./docs/desktop-internals.md).)

**The Code tab is not a webview of claude.ai/code — it's native React over a
main-process `LocalSessionManager` that drives sessions via the bundled
`@anthropic-ai/claude-agent-sdk` 0.3.222, the same SDK csm uses (`^0.3.220`).
Architecturally, Desktop's Code tab and csm are siblings: both are Agent SDK
hosts writing to the same on-disk store.** Desktop resolves transcripts from
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<encoded-cwd>/<session-id>.jsonl`
— the docs' claim that Desktop keeps "separate session history" is true only of
its sidebar metadata, not the transcripts. It can even `importCliSession()` a
transcript your bot created and resume it against the *same* file.

Three findings that bear directly on the design above:

- **Desktop's main session loads `settingSources: ["user","project","local"]`,
  so csm's `PreToolUse`/`SessionStart` hook genuinely fires inside a
  Desktop-hosted session** — the premise [`src/hook.ts`](./src/hook.ts) depends
  on is real, not hopeful. (Desktop's side-chats and summary forks use
  `settingSources: []` and skip the hook, but they don't write the main
  transcript either, so that's consistent.)

- **Anthropic's own interlock is server-side worker-epoch fencing — and it
  guards the wrong resource for our problem.** The Remote Control bridge issues a
  monotonic `worker_epoch`; when a second worker registers, the server fences the
  older one with HTTP 409 (`epoch superseded`). That cleanly arbitrates *who owns
  the cloud stream to your phone* — but there is **no lock on the local JSONL** in
  Desktop at all. Two SDK processes appending to one transcript is exactly the
  race csm's advisory-claim interlock closes, and Desktop closes it *less* than
  csm does. csm solved the half Anthropic left open; Anthropic solved a half csm
  doesn't have.

- **Killing a peer's session process is pointless — Anthropic reaches the same
  conclusion.** Desktop's memory governor evicts idle sessions by *pausing*
  (never killing) them, since a paused session just resumes from the shared
  transcript. That's the same reasoning behind csm dropping its `takeover`
  SIGTERM ([above](#session-interlock-slack--desktop)).

The stronger idea worth stealing from Anthropic: an epoch **fence** rejects a
superseded writer on its *next write*, eliminating the residual double-write
window csm's presence/activity heuristic leaves open. csm has no server, but the
bot's own session store could play that authority role for the bot's own
surfaces. See [`docs/desktop-internals.md`](./docs/desktop-internals.md) for the
full teardown, the CCR bridge protocol, and Desktop's resource model.

## Setup

Requires Node ≥ 20.12 (every entrypoint uses `process.loadEnvFile`, added in 20.12) and a working local `claude` install (interactive `claude --resume` should already work in your project directory).

1. **Create the Slack app** from [`manifest.json`](./manifest.json) at <https://api.slack.com/apps> → *Create New App* → *From a manifest*. This enables the agent (`agent_view`) Messages tab, Socket Mode, and the needed scopes.
2. **Install to your workspace**, then collect the **Bot User OAuth Token** (`xoxb-…`) and an **App-Level Token** (`xapp-…`, scope `connections:write`).
3. **Configure:**
   ```bash
   cp .env.example .env
   # fill in SLACK_BOT_TOKEN, SLACK_APP_TOKEN, CSM_CWD, CSM_ALLOWED_USERS
   ```
   `CSM_ALLOWED_USERS` is **required and fails closed** — until your Slack member
   ID is in it, the bot refuses every message. Find it in Slack under your profile
   → *Copy member ID*.
4. **Give the agent credentials.** The spawned `claude` needs its own auth — an
   interactive login is not always enough (see [Credentials](#credentials)). The
   quick path: set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or
   `ANTHROPIC_API_KEY` in `.env`.
5. **Build and check:**
   ```bash
   npm install
   npm run build
   npm run doctor     # validates config, credentials, Slack scopes, session store
   ```
6. **Run:**
   ```bash
   npm start          # or: npm run dev
   ```
7. Open the app's **Messages** tab in Slack and send it a task.

**Optional — cross-surface interlock.** If you'll drive the same session from
both Slack and the desktop/terminal, install the session-lock hook so the two
don't clobber the shared transcript (see [Session interlock](#session-interlock-slack--desktop)):
```bash
node dist/hook.js install          # or: install --mode warn  (advisory, doesn't block)
node dist/hook.js doctor           # validate the install
```

### Deployment (macOS)

To keep claude-slack-mirror running across crashes, logout, and reboot, install it as a
launchd LaunchAgent:

```bash
npm run build
npm run service install      # writes ~/Library/LaunchAgents/com.claude-slack-mirror.plist and loads it
```

`RunAtLoad` starts it at login; `KeepAlive` restarts it on crash. The installer
detects the repo, `node`, PATH, and TLS CA (`$NODE_EXTRA_CA_CERTS`) at install
time — nothing is hardcoded, so the same command works on any machine. Manage it
with:

```bash
npm run service status       # loaded? running? pid
npm run service restart
npm run service logs         # tail stdout/stderr (~/Library/Logs/csm.*.log)
npm run service uninstall
```

A LaunchAgent runs in your login session — which is what gives the spawned
`claude` access to your keychain, environment, and corporate CA — so it starts
at login rather than at the boot screen. That's the right trade-off for a
personal machine; a headless always-on host would need auto-login or a root
LaunchDaemon (which loses keychain access).

### Deployment (Docker)

Runs turns inside the container (Linux tools, mounted paths only) — a sandbox
for phone-approved commands:

```bash
CSM_PROJECT=/abs/path/to/your/project \
UID=$(id -u) GID=$(id -g) \
docker compose up --build
```

`CSM_PROJECT` **must be the identical absolute path on the host**: sessions are
keyed by encoded `cwd`, so it's mounted at that same path (and forced as
`CSM_CWD`) — mount it anywhere else and the container silently forks the session
store away from the host. The image builds its own `node_modules` (the SDK ships
per-platform native binaries) and runs as your uid/gid so agent-written files
aren't root-owned. Socket Mode is outbound-only, so no ports are published.

### Credentials

The agent needs its own credentials — an interactive Claude Code login is not
always enough. On some setups (notably the desktop app) auth is injected into
that app's own child processes and never persisted to disk, so a standalone
service gets `Not logged in · Please run /login`.

- **Subscription:** run `claude setup-token` and put the result in `.env` as
  `CLAUDE_CODE_OAUTH_TOKEN`.
- **API key:** set `ANTHROPIC_API_KEY`.
- **Enterprise:** Claude Code's [`apiKeyHelper`](https://code.claude.com/docs/en/settings)
  setting runs a script to mint credentials dynamically (refresh interval via
  `CLAUDE_CODE_API_KEY_HELPER_TTL_MS`), which suits secret-manager setups and
  avoids a static token on disk. Note it feeds `X-Api-Key`/`Authorization:
  Bearer`, so it expects a real API key — a subscription OAuth token fails
  there with `Invalid API key`.

### Using any Anthropic-compatible endpoint

Because claude-slack-mirror inherits whatever the spawned `claude` is configured with,
a gateway or provider that speaks the Anthropic Messages API needs only two
lines in `.env`:

```
ANTHROPIC_BASE_URL=https://your-endpoint.example.com
ANTHROPIC_AUTH_TOKEN=your-key
```

Keys in `.env` survive the env-scrubbing allowlist by design; ambient
`ANTHROPIC_*` variables inherited from whatever launched the process are
stripped. This covers LiteLLM and similar gateways, and providers exposing
Anthropic-compatible endpoints directly (z.ai, Moonshot, DeepSeek, …).

To verify the plumbing with no provider credentials at all, a stub is
included — it answers every turn with `FAKE-PROVIDER-OK`:

```bash
npx tsx scripts/fake-provider.ts 8399
ANTHROPIC_BASE_URL=http://localhost:8399 ANTHROPIC_AUTH_TOKEN=fake claude -p "hi"
```

Verified against both the bare CLI and claude-slack-mirror's own runner. Caveat: the
stub proves routing, not quality — tool-calling fidelity on third-party
models varies, and the approval gate depends on well-formed `tool_use`
blocks.

### Using Amazon Bedrock

claude-slack-mirror sets no backend config of its own. Point your local `claude` at Bedrock first (either `claude` → `/setup-bedrock`, which writes to `~/.claude/settings.json`, or export `CLAUDE_CODE_USE_BEDROCK=1` + `AWS_REGION`), confirm `claude` works, then run claude-slack-mirror in that same environment.

## Testing

Two smoke scripts cover the layers independently, so neither needs a human in
the loop:

```bash
npm run doctor                                # config/scopes/auth pre-flight
npm test                                      # offline unit tests (limits, scoping, store, commands)
npm run test:locks                            # offline session-interlock + hook-config tests
npx tsx scripts/smoke-slack.ts <channel-id>   # Slack rendering, no agent — <channel-id> is the app's DM with you (a D… id)
npx tsx scripts/smoke-agent.ts                # agent + gate + resume, no Slack
npx tsx scripts/mirror.ts <session-id> <channel-id>   # read-only follow, no agent
```

`npm test` and `npm run test:locks` need no credentials or network; the rest do.
Run `test:locks` whenever you touch `src/session/lock.ts`, `mirror.ts`, or
`hookConfig.ts`.

`smoke-slack` drives `Timeline` against the live API (stream open, task cards
in each state, chunked text, close-with-blocks). It catches the class of bug
that only appears on real calls — the `streaming_mode_mismatch` from mixing
chunk and top-level text forms showed up here in seconds.

`smoke-agent` runs real Claude turns with Slack stubbed and approvals
auto-granted, asserting the gate fires, the transcript lands where the CLI
looks, and a resumed session still remembers the first turn.

## Constraints & open questions

- **Not every tool call is gated.** Claude Code classifies some commands as
  trivially safe and auto-approves them before the permission callback runs —
  a bare `echo` never prompts, while `touch …` does. The gate is a
  meaningful control over state-changing work, not a guarantee that you see
  every action.
- **"Always allow" scopes to the executable, not the whole tool.** Approving a
  Bash command with "Always allow" remembers only `Bash(<exe>)` (e.g.
  `Bash(git)`), and a command containing shell metacharacters never offers the
  button and stays allow-once — you can't accidentally grant unrestricted shell.
  Non-Bash tools are remembered by tool name.

- **One machine.** Sessions resolve by encoded `cwd` on the local disk; this is inherently single-host. Reach it from your phone via Slack, which is the point.
- **Single-writer.** One session is a single-writer JSONL transcript with no OS-level lock, so two drivers appending at once would race it. The bot serializes its own turns per thread and defers to the desktop only while it's actively mid-turn (the [Session interlock](#session-interlock-slack--desktop)); a residual double-send within one poll window can still overlap.
- **Blocks-in-stream is unverified.** Slack's docs say interactive blocks belong on `chat.stopStream`, but the SDK types accept a `blocks` chunk on `appendStream`. claude-slack-mirror currently closes the stream to render an approval card, then reopens — the segmented-stream approach. If mid-stream blocks prove reliable against the live API, this can be simplified.
- **You supply your own credentials.** Per Anthropic's Agent SDK terms, third-party products may not offer claude.ai login; claude-slack-mirror uses whatever auth your local `claude` already has.

## License

MIT
