# AGENTS.md

Working notes for developing, testing, and running **claude-slack-mirror** (csm).
Read this before touching the code — it captures the non-obvious parts that the
source comments assume you already know.

## What it is

A Socket-Mode Slack bot that drives **local** Claude Code sessions from a Slack
**agent-timeline** thread, writing to the *same* on-disk transcript the CLI uses
so `claude --resume <id>` continues a Slack-driven session and vice versa. Built
for Claude Code pointed at a **third-party backend** (Bedrock / Vertex / Mantle /
any Anthropic-compatible gateway), where Anthropic's first-party remote control
is unavailable. Single-operator by design.

Two runnable binaries (`package.json` `bin`):
- `dist/index.js` — the bot.
- `dist/hook.js` — the Claude Code session-lock hook (installs itself into
  `~/.claude/settings.json`; runs inside *both* the bot's SDK sessions and the
  desktop/terminal `claude`).

## Layout

```
src/
  index.ts              entrypoint: load .env, wire SIGTERM/SIGINT → shutdown()
  config.ts             env → Config; required-var checks; operatorEnvKeys
  hook.ts               dist/hook.js — session-lock hook + self-install/doctor
  slack/
    app.ts              (~1200 lines) Bolt app: message handler, turn loop,
                        interlock gate, control server, catch-up, mirrors
    timeline.ts         Timeline: chat.startStream/appendStream/stopStream wrapper
    blocks.ts           pure Block Kit builders (approval cards, task cards, Qs)
    limits.ts           Slack size constants + fence-aware chunkText
    encoding.ts         versioned, fail-closed codec for approval button values
    commands.ts         bare-word text commands (help/sessions/model/mode/…)
  approval/registry.ts  Slack-agnostic approval state machine + Bash scoping
  session/
    runner.ts           runTurn(): spawns query({resume}) per turn, canUseTool gate
    mirror.ts           SessionMirror (tail transcript) + midTurn() busy/idle signal
    lock.ts             claim-file interlock: acquire/release/conflict/liveOrNull
    hookConfig.ts       pure settings.json merge/remove/validate
    store.ts            SessionStore: thread ⇄ session map (threads.json)
    backfill.ts         bounded history summary posted on attach
scripts/                tsx/.mjs utilities — see Testing & Deployment below
docs/session-locks.md   interlock design doc (see "Known stale docs")
docs/comparison.md      historical gap analysis vs afk-code / OpenClaw
examples/settings.hooks.json   manual hook-wiring fallback
```

## Build / dev / run

| Command | What |
|---|---|
| `npm install` | deps (only 2 prod: `@anthropic-ai/claude-agent-sdk`, `@slack/bolt`) |
| `npm run build` | `tsc` → `dist/` (needed before `npm start`, `service install`, `hook.js install`) |
| `npm run dev` | `tsx watch src/index.ts` — hot reload, no build |
| `npm start` | `node dist/index.js` — needs a prior build |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run doctor` | pre-flight: config, creds, Slack scopes, session store |

**Node ≥ 20.12** (not just ≥ 20): every entrypoint calls `process.loadEnvFile`,
added in 20.12 / 21.7. On 20.0–20.11 it crashes with `loadEnvFile is not a
function` before reading `.env`.

`.env` is loaded relative to `process.cwd()` (`src/index.ts`), so run from the
repo root. Real env vars already set take precedence over `.env`.

## Testing

No test framework — tests are plain `tsx` scripts that `assert`/exit-nonzero.

**Offline, no credentials** (run these in CI / before every commit):
- `npm test` → `scripts/test-limits.ts` — pure logic: `chunkText`/`truncateDetail`
  limits, `permissionScope` (Bash command-injection cases must scope to `null`),
  `SessionStore` field preservation, command routing, approval encode/decode.
- `npm run test:locks` → `scripts/test-locks.ts` — the interlock + hookConfig.
  Uses a throwaway `CSM_LOCK_DIR`, a live pid (self) and a dead pid, and spawns a
  real `sleep` victim. **Run this whenever you touch `session/lock.ts`,
  `mirror.ts`, or `hookConfig.ts`.**

**Need credentials / live services** (manual, they post to real Slack / spawn a real agent):
- `npx tsx scripts/smoke-slack.ts <channel-id>` — Timeline + approval cards
  against the real Slack API. `<channel-id>` is the app's **DM with you** (a
  `D…` id: open the bot DM, copy the conversation ID). Needs `SLACK_BOT_TOKEN`.
- `npx tsx scripts/smoke-agent.ts` — real Claude turns, Slack stubbed, approvals
  auto-granted. Asserts the gate fires, the transcript lands where the CLI looks,
  resume keeps the same session id, and interrupt aborts an in-flight turn. Needs
  agent credentials + `CSM_CWD`.
- `npx tsx scripts/mirror.ts <session-id> <channel-id>` — standalone read-only
  mirror; needs only `SLACK_BOT_TOKEN`, never drives a session.
- `npx tsx scripts/fake-provider.ts [port]` — minimal Anthropic-compatible
  endpoint (default `:8399`); every reply is `FAKE-PROVIDER-OK`. Point the stack
  at it with `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN=fake` to test routing
  with no real provider. It ignores the prompt and can't use tools.

Footgun: `scripts/probe-limits.ts` hardcodes its `.env` path to
`$HOME/claude-slack-mirror/.env`, so it only finds creds if the repo lives at
`~/claude-slack-mirror`.

## Deployment

**launchd (macOS)** — `scripts/service.sh` via `npm run service <cmd>`:
`install` (needs `dist/` built first), `uninstall`, `restart`, `status`, `logs`.
- Label `com.claude-slack-mirror` (override `CSM_SERVICE_LABEL`), domain
  `gui/$(id -u)`, plist at `~/Library/LaunchAgents/<label>.plist`.
- Logs: `~/Library/Logs/csm.out.log` and `csm.err.log`.
- `restart` = `launchctl kickstart -k gui/$(id -u)/com.claude-slack-mirror`
  (sends SIGTERM; `index.ts` runs `shutdown()` before exit).
- `install` **kills stray hand-started instances** (`pkill -f 'node .*dist/index.js'`)
  to free the control port, then bootstraps launchd as the owner.
- It bakes an explicit `PATH` (node + claude dirs, `~/bin`, `~/.bun/bin`,
  homebrew, system) into the plist because launchd hands a bare PATH. TLS CA
  from `CSM_CA_BUNDLE` / `NODE_EXTRA_CA_CERTS`.

**Docker** — `docker-compose.yml` + multi-stage glibc `Dockerfile`:
```bash
CSM_PROJECT=/abs/path/to/project \
UID=$(id -u) GID=$(id -g) \
docker compose up --build
```
- **`CSM_PROJECT` must be the identical host absolute path**, mounted at that
  same path and used as `working_dir`/`CSM_CWD`. Sessions are keyed by *encoded
  cwd* (see below) — mounting elsewhere silently forks the session store so host
  and container stop seeing each other's sessions.
- Deps install **inside** the image (`node_modules`/`dist` are `.dockerignore`d):
  the SDK ships per-platform native binaries, so a host `node_modules` is the
  wrong architecture.
- Runs as your uid/gid (build args, default 1000) so agent-written files aren't
  root-owned. Mounts `~/.claude/projects` (rw), `~/.claude/settings.json` (ro,
  carries backend config), `~/.claude-slack-mirror` (rw). Socket Mode is
  outbound-only — no published ports.

**Session-lock hook** (needed for the cross-surface interlock to do anything):
```bash
node dist/hook.js install            # block mode (hard interlock)
node dist/hook.js install --mode warn # advisory: inject a warning, don't block
node dist/hook.js doctor             # validate; exits nonzero if unhealthy
node dist/hook.js uninstall          # remove only our entries
```
Idempotent; writes a timestamped `settings.json.bak-…` first; merges/removes
only entries whose command contains `dist/hook.js`.

## The session model (load-bearing)

- **Transcript path.** `transcriptPath(cwd, sessionId)` =
  `~/.claude/projects/<encoded>/<sessionId>.jsonl`, where `<encoded>` replaces
  **every** non-alphanumeric char in the absolute cwd with `-`
  (`mirror.ts:57`). Lossy (two cwds *can* collide) but it matches Claude Code's
  own scheme. This is why `CSM_CWD` and the Docker mount path must match exactly.
- **Single writer.** A session is one linear JSONL that every driver reads and
  appends to; **there is no OS-level lock.** Two drivers appending at once
  clobber the transcript.
- **Per-turn spawn.** The bot has no long-lived session process. `runner.ts`
  spawns a fresh `query({ resume: sessionId })` per Slack message, with
  `settingSources: ["user","project","local"]` (this is what inherits the
  third-party backend from `~/.claude/settings.json` and shares the on-disk
  session), and injects `env.CSM_SURFACE=slack`.
- **Env scrubbing.** `agentEnv()` (`runner.ts`) drops every ambient `CLAUDE_*` /
  `ANTHROPIC_*` / `CLAUDECODE` var *except* the keys the operator wrote in
  `.env`. Prevents a parent Claude session's short-lived auth/routing from
  leaking into the spawned agent.
- **Thread ⇄ session map.** `SessionStore` → `<CSM_STATE_DIR>/threads.json`
  (default `~/.claude-slack-mirror/threads.json`). Stores `{sessionId, cwd,
  lastSeenTs, mirrored}`; atomic write-then-rename; `lastSeenTs` is monotonic
  (offline catch-up).
- **Control server.** Loopback `127.0.0.1:$CSM_CONTROL_PORT` (default 4319),
  `POST /attach` — how the `attach-slack` skill / `scripts/attach.mjs` binds a
  running CLI session to a Slack thread from the CLI side.

## The interlock — THREE layers, and they don't agree

This is the most confusing part of the codebase. There are three enforcement
points and two different policies:

1. **The bot's in-turn gate** (`slack/app.ts` message handler, and again in
   `runner.ts` before `acquire`). **Activity-gated:** defers/​warns only when
   `conflict(sessionId,"slack")` (another surface holds a live claim) **AND**
   `midTurn(cwd, sessionId)` (that surface is *actively* iterating). If the other
   surface is idle, Slack **takes the next turn** — no eviction, nothing killed.
2. **The "thinking" indicator** (`app.ts` mirror `onTick`). Same
   `conflict && midTurn` pair, used to render the `🖥️ <surface> · thinking`
   card while another surface drives.
3. **The settings.json hook** (`hook.ts` `check` on UserPromptSubmit / PreToolUse).
   **Presence-gated only:** blocks (exit 2) — or warns, under `CSM_LOCK_MODE=warn`
   — whenever `conflict()` finds *any* live claim from the other surface. It does
   **not** consult `midTurn()`.

⚠️ **Consequence:** the hook can block a turn on presence that the bot's own gate
would have allowed (idle-but-open tab). If you change one policy, decide
consciously whether the other should follow. `docs/session-locks.md` describes
the *hook's* presence model in its enforcement table (accurate) but its "Desktop
wins / read-only while a tab is open" prose is **stale** for the bot's gate.

**`midTurn()` = the `end_turn` signal** (`mirror.ts:81`): reads the last 64 KB of
the transcript, scans back to the last `assistant` message, returns
`stop_reason == null ? true : stop_reason !== "end_turn"`. So `end_turn` = idle;
`tool_use` or a still-streaming (no `stop_reason`) message = busy. Keyed on the
last *assistant* message so a freshly appended user prompt doesn't read as busy.
**Fails open** (any read error → `false`/idle). Ceiling: a single assistant
message > 64 KB reads as idle (`TAIL_BYTES`).

**Claims** (`lock.ts`): one file per `(session, surface)` under
`<stateDir>/session-locks/` (override `CSM_LOCK_DIR`). Liveness is **PID-first**
(`kill(pid,0)` + `ps -o lstart` start-time match to defeat PID reuse), with a
**generous 45-min TTL** backstop only — *not* the primary lease, because hooks
are event-driven with no heartbeat, so a short TTL would falsely expire an
idle-but-open session. Bot holds its claim **per turn** (acquire at start,
release in `finally`); a desktop claim lives as long as the tab is open. The
whole subsystem **fails open** — a guard bug must never wedge a session; check
`node dist/hook.js list` if in doubt.

## Slack layer gotchas

- **Status enum is `complete`, not `completed`** (`timeline.ts`).
- **Assistant text must be a `markdown_text` *chunk*, never the top-level
  `markdown_text` param** — mixing forms on a `task_display_mode` stream →
  `streaming_mode_mismatch`.
- **`msg_too_long` is a *cumulative* ceiling** (~12,000 chars measured), not
  per-append. Chunking alone can't avoid it — the stream must roll over.
  `MAX_STREAM_CHARS=9000` triggers rollover; `MAX_TEXT_CHUNK=3500` (< Slack's
  4000 because `<@U…>` entities count expanded).
- **`message_not_in_streaming_state` / `not_in_streaming` / `message_not_found`**
  = the stream was closed server-side (idle timeout or a concurrent stop on a
  shared thread). `timeline.ts` reopens and replays the batch once; `stop()`
  treats them as already-closed and ignores. (This is the recurring line in
  `csm.err.log` — non-fatal.)
- **`text()`/`task()` are best-effort** (log-and-drop); **`blocks()` throws on
  purpose** — the throw drives `runner.ts`'s fallback of closing the stream and
  posting the approval card as a separate message (the "segmented-stream"
  approach, because whether interactive blocks work mid-stream is untested).
- **Retry** honors `Retry-After` on rate limits and retries a whitelist of
  transient 5xx; malformed-request errors (`invalid_blocks`,
  `streaming_mode_mismatch`) short-circuit — no wasted retries.

## Security invariants — don't weaken these

- **Sender + approver allowlist** (`CSM_ALLOWED_USERS`, `app.ts`). **Fails
  closed:** unset → every message refused. It gates shell access to the host.
- **Approval gate** runs via `canUseTool` in `default` mode with no allow rules,
  because auto-approved tools (allow rules / `acceptEdits` / `bypassPermissions`)
  skip the callback. `bypassPermissions` is deliberately **not** offered as a
  `mode` — it would silently remove the gate that is this project's reason to exist.
- **Scoped always-allow** (`approval/registry.ts` `permissionScope`): a Bash
  grant narrows to `Bash(<exe>)` (`git status` → `Bash(git)`); a command with
  shell metacharacters `[;&|`$(){}<>]` or a newline returns `null` — the
  "Always allow" button is hidden AND `resolve()`/`isAlwaysAllowed` refuse to
  remember it. Keyed on the **Slack thread**, not the session id (the id doesn't
  exist until the agent's first init message).
- **Approval timeout fails closed** to deny; the button value is a versioned,
  fail-closed codec (`encoding.ts`) so a malformed payload is never read as an
  approval.
- **Image-only artifact upload** — only `Write`/`Edit`/`NotebookEdit` to an image
  path is uploaded; uploading every touched file would leak source into Slack.

## Environment variables

Required: `SLACK_BOT_TOKEN` (`xoxb-`), `SLACK_APP_TOKEN` (`xapp-`, `connections:write`),
`CSM_CWD`, **`CSM_ALLOWED_USERS`** (comma/space Slack member IDs — fails closed).

Agent creds (one of): `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`),
`ANTHROPIC_API_KEY`, or a backend selector (`CLAUDE_CODE_USE_BEDROCK`+`AWS_REGION`,
`CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_MANTLE`). An interactive Claude login is
**not** always enough — desktop-app auth isn't persisted to disk.

Optional: `CSM_APPROVAL_TIMEOUT_MS` (300000), `CSM_STATE_DIR`
(`~/.claude-slack-mirror`), `CSM_CONTROL_PORT` (4319), `CSM_ATTACH_USER`,
`CSM_SURFACE` (bot sets `slack`; else `desktop`), `CSM_LOCK_DIR`, `CSM_LOCK_MODE`
(`warn`|`block`), `CSM_DEBUG`, `CLAUDE_CONFIG_DIR`, `CSM_SERVICE_LABEL`,
`CSM_CA_BUNDLE`/`NODE_EXTRA_CA_CERTS`. Docker: `CSM_PROJECT`, `UID`, `GID`, `HOME`.

Required Slack scopes: `assistant:write`, `chat:write`, `im:history`, `im:read`,
`im:write`; optional `commands`, `files:write` (image upload). `npm run doctor`
checks all of this live.

## Conventions & working agreement

- **Fail open on session-lifecycle code, fail closed on security.** The interlock
  and hook must never wedge a session; the sender allowlist and approval gate must
  never default to permit. Keep both invariants when editing.
- **Commit/push only when explicitly asked.** Default branch is `main`; remote
  `git@github.com:bachajon/claude-slack-mirror.git`. The repo-local OSS identity
  is `bachajon` — don't change the global git identity.
- **Commit trailer:** `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`.
- **Verify before claiming done** — check `git log origin/main..HEAD` / branch +
  MR state rather than asserting; run `npm run typecheck` + `npm run build` +
  `npm test` before saying a change is complete.
- **ponytail** house style: prefer deletion, reuse what's here, mark deliberate
  simplifications with a `ponytail:` comment naming the ceiling (see `mirror.ts`,
  `runner.ts`).

## Known stale docs (fix if you touch these areas)

- `docs/session-locks.md` — "Scope: per-turn" and "Desktop wins: Slack is
  read-only while a desktop session is live" describe the **old presence-based**
  bot gate. The bot is now activity-gated (`conflict() && midTurn()`). The hook
  *is* still presence-based, so scope any rewrite to say which layer you mean.
- `docs/comparison.md` — a historical gap analysis; several "gaps" (interrupt,
  image output, chunking, send queue, `sessions`/`model`/`mode`/`compact`, scoped
  always-allow) have since shipped. Treat as a dated snapshot, not current state.
