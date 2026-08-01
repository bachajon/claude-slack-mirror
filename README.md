# claude-slack-mirror

Drive your **local** Claude agent sessions from a **Slack agent timeline** — and pick the same session back up in your terminal with `claude --resume`.

Built for people running Claude Code against a **third-party inference backend** (Amazon Bedrock, Google Vertex AI, the Mantle endpoint, or any custom gateway), who therefore can't use Anthropic's first-party remote-session features but still want to check in on and steer a running session from their phone.

> Status: working end to end against a live workspace — streaming timeline, approval
> gates (verified with real button taps), two-way session mirroring, Docker
> deployment, offline catch-up. Single-operator by design. PRs welcome.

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
- **Collision interlock (optional).** If you attach Slack to a session you also drive on the desktop, a hook-based lock stops the two from clobbering the shared transcript — it blocks a turn on a session the other surface is actively driving. See [Collisions & session locks](./docs/session-locks.md).

## Setup

Requires Node ≥ 20 and a working local `claude` install (interactive `claude --resume` should already work in your project directory).

1. **Create the Slack app** from [`manifest.json`](./manifest.json) at <https://api.slack.com/apps> → *Create New App* → *From a manifest*. This enables the agent (`agent_view`) Messages tab, Socket Mode, and the needed scopes.
2. **Install to your workspace**, then collect the **Bot User OAuth Token** (`xoxb-…`) and an **App-Level Token** (`xapp-…`, scope `connections:write`).
3. **Configure:**
   ```bash
   cp .env.example .env
   # fill in SLACK_BOT_TOKEN, SLACK_APP_TOKEN, CSM_CWD
   ```
4. **Run:**
   ```bash
   npm install
   npm run build
   npm start          # or: npm run dev
   ```
5. Open the app's **Messages** tab in Slack and send it a task.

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

## TODO — road to usable

Derived from reading the source of the two closest prior projects; see
[docs/comparison.md](./docs/comparison.md) for the full analysis and the
architectural caveat (afk-code drives a PTY and sends *keystrokes*, so its
command set doesn't port directly — the capabilities do, via SDK options).

### M1 — Reliable delivery (blocks everyday use) — **done**

- [x] **Chunk outgoing text**, splitting on paragraph → line → word boundaries
      and keeping markdown code fences balanced across the split.
- [x] **Roll over to a new stream message** near Slack's per-message ceiling.
      This was the actual bug: a single 3,500-char append is fine, but a stream
      dies with `msg_too_long` once its *cumulative* content passes ~12,000
      chars — so chunking alone never fixed it. Measured with
      `scripts/probe-limits.ts`; verified by delivering a 21,959-char payload.
- [x] **Send queue with pacing + retry** — serialized sends, 120ms spacing,
      retry on rate limits (honoring `Retry-After`) and transient 5xx, while
      failing fast on malformed requests that would fail identically on retry.
- [x] **Truncate oversized tool output** in task-card details.
- [x] **Markdown fallback** — a markup-related rejection is retried once with
      formatting stripped, so an answer degrades instead of vanishing.

### M2 — Control (needed to run it unattended)

- [x] **Interrupt a running turn.** Send `stop` (or interrupt/cancel/abort) in
      the thread. Handled *before* the turn lock is taken — a running turn holds
      that lock, so a queued stop would only be read after the thing it was
      meant to stop had finished. Uses the SDK's `query.close()`; `interrupt()`
      needs streaming-input mode, which we don't use yet.
      Verified: a `sleep 45` turn aborts in ~6s without completing.
- [x] **Scope "Always allow" to a command, not a whole tool.** Approving
      `git status` now grants `Bash(git)`, not all of `Bash`. Commands
      containing shell metacharacters get no scope at all and stay
      one-time-approval only — `ls; rm -rf /` must never be remembered as
      "always allow ls". The button is hidden when no safe scope exists.
- [x] **Fix `sessionKey: "pending"`** — always-allow is now keyed on the Slack
      thread, which is known upfront, rather than a session id that doesn't
      exist until the agent's first init message.
- [x] **Graceful shutdown** — SIGTERM/SIGINT refuse new turns, abort in-flight
      ones, deny anything blocked on a human, then close the connection. A
      second signal forces exit rather than hanging.

### M3 — Usability (needed by anyone who didn't build it)

Two surfaces, because neither covers everything:

**In-thread messages** — bare words, no leading `/`. A leading slash is
intercepted by Slack itself (`/help` opens Slack's own help and never reaches
the app). Patterns are anchored so prose is never swallowed: "help me debug
this" is a prompt, `help` is a command.

**`/csm <subcommand>`** — a namespaced slash command, so it doesn't
collide with Slack's built-ins. Limited by design: a slash command payload
carries `channel_id` but **no `thread_ts`**, so it cannot address a specific
thread. `sessions` and `stop` work from it; `mirror`/`model`/`mode`/`project` are
thread-scoped and stay message-only, with the slash command saying so instead
of silently applying them to the wrong place.

- [x] `help` — lists the commands.
- [x] `sessions` — recent sessions for the project, with titles and ages,
      marking the one this thread is bound to.
- [x] `model <name>` — per-thread model override.
- [x] `mode <default|plan|acceptEdits|auto|dontAsk>` — per-thread permission
      mode, with warnings where a mode weakens the Slack gate (`acceptEdits`
      auto-approves file edits; `auto` hands most decisions to a model
      classifier). `bypassPermissions` is deliberately not offered. The
      `auto`/`dontAsk` support was added by the agent itself, driven from a
      Slack thread — the first feature this project shipped through its own
      bridge.
- [x] `/csm` slash command for `help`, `sessions`, `stop` (see the
      thread-context limitation above).
- [x] `compact` — summarizes the conversation to free context. Runs as a turn
      rather than a direct reply, because it is Claude Code's own slash
      command; the reply confirms when a compaction boundary was emitted.
- [x] **Notification hygiene** — approvals @-mention you (a threaded card
      alone may not raise a phone push); routine progress and completions do
      not. Slack has no per-message `disable_notification` equivalent to the
      one afk-code uses on Telegram, so mention discipline is the available
      lever.

### M4 — Adopt an existing session

Today a Slack thread can only start a *new* session. The common real case is
the opposite: you already have a long session on disk and want to continue it
from your phone. The SDK exposes everything needed —
`listSessions({dir})`, `getSessionInfo(id)`, `getSessionMessages(id, {limit, offset})`,
`forkSession(id, {upToMessageId, title})`.

- [x] **CLI-initiated attach** — the `attach-slack` skill (or
      `node scripts/attach.mjs`) makes a thread a two-way window on the current
      session: turns driven from the CLI or desktop app appear in Slack, and
      messages sent in Slack resume that same session. It runs from the session
      you want mirrored (reading `CLAUDE_CODE_SESSION_ID`) and calls claude-slack-mirror's
      loopback control endpoint, which records the session's `cwd` so turns run
      where it lives and replays the last ~50 messages (configurable). A
      safeguard enforces one live thread per session (`--force` relocates it,
      `unmirror` stops it). Attach is deliberately *not* a Slack command —
      letting the UI create threads made it trivial to spawn ones bound to
      nothing, and to mirror one session into several threads at once.
- [x] **`sessions` picker** — lists recent sessions for the agent's cwd with
      title and age, so you can pick one without knowing UUIDs.
- [x] Own-turn deduplication — turns this service drives are already streamed
      live by the timeline, so the tail skips entries it wrote (`sdk-ts`)
      rather than posting everything twice.
- [x] **Backfill history into the thread** — `mirror` follows up with a
      summary of where the session left off. Deliberately a window, never a
      dump: sessions routinely reach megabytes (the one this was built in hit
      4.6MB), which is orders of magnitude past Slack's limits and would bury
      the thread anyway. Tool results are omitted as machine-facing noise.
      Verified against that 4.6MB session: 1,250 messages rendered to 676
      characters.

### M5 — Deployment

Two modes, because tool calls run wherever the SDK spawns `claude` — a
process can't spawn across the container boundary (that would be a sandbox
escape), so this is a real fork, not a config knob:

- **Host mode** (`npm run service install`) — the service runs on the
  Mac under launchd (restart on crash, start at login). Slack turns execute
  on the *actual system*: any path, macOS tools, host processes. The approval
  gate is the only barrier — this is remote control, treat it that way.
- **Docker mode** (`docker compose up`) — turns execute inside the container:
  Linux tools, mounted paths only. A deliberate sandbox for phone-approved
  commands, at the cost of not really driving the machine (a thread whose
  session lives outside the mounts sees an almost-empty directory).

The middle option — Slack plumbing in Docker, execution on the host — was
considered and rejected: it requires a privileged host daemon taking commands
from the container, at which point the dangerous part runs on the host anyway
and the container only adds an RPC layer.


- [x] **Dockerized** — `Dockerfile`, `.dockerignore`, `docker-compose.yml`.
      Two non-obvious constraints are handled: dependencies install *inside*
      the image (the SDK's native binary is per-platform, so a host
      `node_modules` is the wrong architecture), and the project mounts at its
      *identical absolute path* (sessions are keyed by encoded cwd, so mounting
      at `/workspace` silently forks the session store away from the host).
- [x] **Container verified** — builds, installs the `linux-arm64` SDK binary
      (not the host's darwin one), runs as the host uid/gid, reads the host
      session store through the mount at the matching encoded project key, and
      connects to Slack. Still to confirm: a session *created* in-container
      opening via `claude --resume` on the host.
- [x] **Narrower `~/.claude` mount** — mounts `projects/` (writable, the
      transcript store) and `settings.json` (read-only, for backend
      inheritance) instead of the whole directory, which also holds shell
      snapshots, plugin state, and history.
- [x] **Non-root container user** — the image accepts UID/GID build args, guards
      against collisions with the base image's existing ids, and runs as you, so
      files the agent writes into the mounts aren't root-owned. Verified with
      `id` in the running container.

### M6 — Reach

- [x] **Image output** — images the agent writes are uploaded to the thread
      with their path as the caption. Images only: uploading every touched file
      would push source content into Slack for no reason. Capped at 5 files and
      8MB each. Requires the `files:write` scope; without it the thread says so
      once rather than silently dropping the image.
- [x] **`doctor`** (`npm run doctor`) validates config, credentials, Slack
      scopes, and the session store before first run. Every failure hit during
      development was a config problem that surfaced late and confusingly — a
      missing `im:history` scope as total silence, an unauthenticated agent as
      a hang, an inherited proxy as ConnectionRefused. All checkable in seconds.
- [x] **Read-only mirror mode** (`scripts/mirror.ts`) — tails a session
      transcript into a Slack thread and relays new turns. Never spawns the
      agent and needs no model credentials at all, only a Slack token, so
      watching a run is a strictly weaker capability than driving one: nothing
      in this path can execute anything. Verified running with every
      Claude/Anthropic variable stripped from the environment.
- [x] **Offline catch-up.** Slack documents no delivery guarantee for a
      disconnected Socket Mode app, so on startup every known thread is
      reconciled against `conversations.replies` and any messages that arrived
      while the service was down are reported. They are deliberately *not*
      executed — silently running instructions queued at an unknown earlier
      time, with shell access, after the repo may have changed, is not a safe
      default. Verified by rewinding a thread marker and restarting.
- [x] **In-flight approvals across a restart** — denied on shutdown so the
      agent is never left blocked, and the thread is told the turn was
      interrupted and whether it was waiting on you. Re-offering them isn't
      possible: the pending tool call lives in the agent process that shutdown
      terminates, so there is nothing left to approve.
- [x] ~~`app_context_changed` handling~~ — settled as out of scope: it reports
      which Slack channel/thread you're *viewing*, which only matters for an
      assistant that answers questions about Slack content. That's the Slack
      MCP direction this project deliberately declined; the agent works on
      code, not on your workspace.
- [x] **Multi-project threads** — `project <path>` sets the working directory
      for a fresh thread's sessions (refused once a session exists, since a
      session's directory is fixed for its lifetime). Validated in the process
      that runs the agent, so under Docker it reflects what's actually
      mounted. `mirror` continues to follow a session to its own directory
      regardless.

### Done

- [x] Sender authorization — an allowlist gates who can drive the agent, failing
      closed. (OpenClaw: `group-policy.ts`)
- [x] Approver authorization — anyone who can see a card could otherwise tap it.
      (OpenClaw: `approval-auth.ts`)
- [x] Native `agent_view` timeline with task cards — every peer predates this API
      and simulates streaming with `postMessage` + repeated `update`.
- [x] Three-way approval gate (allow-once / always-allow / deny), verified
      end to end with a live button tap.
- [x] Shared session store — a thread maps to a real session id and prints its
      own `claude --resume` command.
- [x] Third-party inference by construction (Bedrock/Vertex/Mantle), the
      differentiator neither peer offers.

## Testing

Two smoke scripts cover the layers independently, so neither needs a human in
the loop:

```bash
npm run doctor                                # config/scopes/auth pre-flight
npm test                                      # offline unit tests
npx tsx scripts/smoke-slack.ts <channel-id>   # Slack rendering, no agent
npx tsx scripts/smoke-agent.ts                # agent + gate + resume, no Slack
npx tsx scripts/mirror.ts <session-id> <channel-id>   # read-only follow, no agent
```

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
- **"Always allow" is per-tool, not per-command.** Approving `Bash` once with
  "Always allow" grants unrestricted shell for the rest of that session, which
  is much broader than Claude Code's own scoped rules (`Bash(ls *)`). Prefer
  "Allow once" for `Bash` until this is tightened.

- **One machine.** Sessions resolve by encoded `cwd` on the local disk; this is inherently single-host. Reach it from your phone via Slack, which is the point.
- **Single-writer.** Turns are serialized per thread. Driving the *same* session from a terminal/desktop and Slack at once would race the transcript (it has no OS-level lock). An optional hook-based interlock detects this and blocks the second driver — see [Collisions & session locks](./docs/session-locks.md).
- **Blocks-in-stream is unverified.** Slack's docs say interactive blocks belong on `chat.stopStream`, but the SDK types accept a `blocks` chunk on `appendStream`. claude-slack-mirror currently closes the stream to render an approval card, then reopens — the segmented-stream approach. If mid-stream blocks prove reliable against the live API, this can be simplified.
- **You supply your own credentials.** Per Anthropic's Agent SDK terms, third-party products may not offer claude.ai login; claude-slack-mirror uses whatever auth your local `claude` already has.

## License

MIT
