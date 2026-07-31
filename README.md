# agentline

Drive your **local** Claude agent sessions from a **Slack agent timeline** — and pick the same session back up in your terminal with `claude --resume`.

Built for people running Claude Code against a **third-party inference backend** (Amazon Bedrock, Google Vertex AI, the Mantle endpoint, or any custom gateway), who therefore can't use Anthropic's first-party remote-session features but still want to check in on and steer a running session from their phone.

> Status: early. Compiles and runs; the streaming/approval flow needs testing against a live Slack workspace. PRs welcome.

## Why this exists

Anthropic's own Remote Control (`/remote-control`) relays a local session to the Claude mobile app — but only over the first-party API (`api.anthropic.com`), not Bedrock/Vertex/Foundry. If your `claude` is pointed at Bedrock, that door is closed.

Every existing open-source Slack bridge (afk-code, claude-threads, slack-claude-agent, OpenClaw's Slack channel) predates Slack's **agent timeline** API and simulates streaming with `chat.postMessage` + repeated `chat.update`. agentline uses the native `chat.startStream` / `appendStream` / `stopStream` path, so tool calls render as real **timeline task cards** and approvals as **Block Kit gates**.

## How it works

```
Slack DM thread  ──►  agentline (Socket Mode bot)  ──►  Claude Agent SDK  ──►  ~/.claude/projects/<cwd>/<session>.jsonl
    (your phone)          thread_ts ⇄ session_id            PreToolUse gate           (the SAME file `claude --resume` reads)
```

- **Shared session store.** The Agent SDK writes to the same on-disk transcript as the Claude Code CLI. A turn you send from Slack lands in the same `<session-id>.jsonl`, so `claude --resume <id>` in that directory continues it, and vice versa.
- **Thread ⇄ session mapping.** Each Slack DM thread binds to one Claude session id (`~/.agentline/threads.json`).
- **Approval gates.** Every tool call routes through a `canUseTool` callback that posts an *Allow once / Always allow / Deny* card to Slack and blocks until you tap one (or a timeout auto-denies, failing closed).
- **Inference backend is inherited, not configured here.** agentline loads your `~/.claude/settings.json` (`settingSources: ["user","project","local"]`), so whatever backend `claude` uses, agentline uses too.

## Setup

Requires Node ≥ 20 and a working local `claude` install (interactive `claude --resume` should already work in your project directory).

1. **Create the Slack app** from [`manifest.json`](./manifest.json) at <https://api.slack.com/apps> → *Create New App* → *From a manifest*. This enables the agent (`agent_view`) Messages tab, Socket Mode, and the needed scopes.
2. **Install to your workspace**, then collect the **Bot User OAuth Token** (`xoxb-…`) and an **App-Level Token** (`xapp-…`, scope `connections:write`).
3. **Configure:**
   ```bash
   cp .env.example .env
   # fill in SLACK_BOT_TOKEN, SLACK_APP_TOKEN, AGENTLINE_CWD
   ```
4. **Run:**
   ```bash
   npm install
   npm run build
   npm start          # or: npm run dev
   ```
5. Open the app's **Messages** tab in Slack and send it a task.

### Using Amazon Bedrock

agentline sets no backend config of its own. Point your local `claude` at Bedrock first (either `claude` → `/setup-bedrock`, which writes to `~/.claude/settings.json`, or export `CLAUDE_CODE_USE_BEDROCK=1` + `AWS_REGION`), confirm `claude` works, then run agentline in that same environment.

## Roadmap

Gaps found by comparing against mature bridges — [OpenClaw](https://github.com/openclaw/openclaw)'s
Slack channel plugin (~29 platforms, deep per-platform hardening) and
[afk-code](https://github.com/clharman/afk-code) (Claude Code → Telegram/Discord/Slack).

**Security — do these before running unattended**

- [x] **Sender authorization.** Any workspace member who can DM the app gets
      shell on the host. Restrict to an allowlist. (OpenClaw: `group-policy.ts`)
- [ ] **Approver authorization.** Anyone who can see an approval card can tap
      it, including a user who didn't start the turn. (OpenClaw: `approval-auth.ts`)
- [ ] **Scope "Always allow" to a command, not a tool.** Approving `Bash` once
      currently grants unrestricted shell for the session; Claude Code's own
      rules are scoped (`Bash(ls *)`).
- [ ] **Fix `sessionKey: "pending"`.** The first approval of a thread is
      recorded before the session id is known, so "Always allow" lands under
      the wrong key.

**Reliability**

- [ ] **Message limits and chunking.** Slack caps text length; long tool output
      or a large answer will fail the call outright. (OpenClaw: `limits.ts`)
- [ ] **Typed error handling + retries** for rate limits and transient Slack
      failures. (OpenClaw: `errors.ts`)
- [ ] **Reconnect handling.** Socket Mode drops; in-flight approvals should
      survive or fail closed with a visible message.
- [ ] **Graceful shutdown** — deny pending approvals and close open streams.
- [ ] **Block fallback text** so notifications and screen readers render.
      (OpenClaw: `blocks-fallback.ts`)

**Features (parity with afk-code)**

- [ ] **Interrupt a running turn.** No way to stop a runaway agent today.
- [ ] **Slash commands**: `/sessions`, `/model`, `/compact`, `/mode`.
- [ ] **Image and file output** — surface artifacts the agent writes.
- [ ] **Read-only mirror mode.** Tail an existing session into Slack with no
      credentials at all — different, much lower-risk security posture.
- [ ] `app_context_changed` handling for context-aware replies.
- [ ] **`doctor` command** to validate config/scopes/auth before first run.

## Testing

Two smoke scripts cover the layers independently, so neither needs a human in
the loop:

```bash
npx tsx scripts/smoke-slack.ts <channel-id>   # Slack rendering, no agent
npx tsx scripts/smoke-agent.ts                # agent + gate + resume, no Slack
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
- **Single-writer.** Turns are serialized per thread. Don't drive the same session from a terminal and Slack simultaneously — the transcript has no locking.
- **Blocks-in-stream is unverified.** Slack's docs say interactive blocks belong on `chat.stopStream`, but the SDK types accept a `blocks` chunk on `appendStream`. agentline currently closes the stream to render an approval card, then reopens — the segmented-stream approach. If mid-stream blocks prove reliable against the live API, this can be simplified.
- **You supply your own credentials.** Per Anthropic's Agent SDK terms, third-party products may not offer claude.ai login; agentline uses whatever auth your local `claude` already has.

## License

MIT
