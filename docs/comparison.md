# Feature comparison

> **Historical snapshot.** This was written early as a gap analysis to plan the
> build order. Many items it lists as missing have since shipped (interrupt,
> image output, chunking + send queue, `sessions`/`model`/`mode`/`compact`,
> scoped always-allow, `doctor`). Read it for the architectural reasoning, not as
> current status — see [`../README.md`](../README.md) for what exists today.

How this project compares to the two closest prior implementations, and what
that implies for what to build next.

Sources read: [afk-code](https://github.com/clharman/afk-code) (`src/cli/run.ts`,
`src/telegram/telegram-app.ts`) and [OpenClaw](https://github.com/openclaw/openclaw)'s
Slack channel plugin (`extensions/slack/src/`, ~90 files).

## The architectural split matters more than the feature list

**afk-code remote-controls a terminal.** It spawns `claude` inside a `node-pty`,
streams the TUI to stdout, and relays a Unix socket (`/tmp/afk-code-daemon.sock`)
into the PTY's stdin. Its commands are therefore *keystrokes*:

| Command | What it actually sends |
|---|---|
| `/interrupt`, `/stop` | Escape |
| `/background`, `/bg` | Ctrl+B |
| `/mode` | Shift+Tab |
| `/compact` | types `/compact` |

**claude-slack-mirror drives the Agent SDK.** There is no terminal and no keystrokes;
control happens through typed options and callbacks. So the parity question is
never "add `/mode`" — it is "what is the SDK equivalent of the capability that
`/mode` exposes." Several map cleanly (`permissionMode`, `model`), one has no
equivalent (`Ctrl+B` backgrounding), and some of ours have no PTY equivalent at
all (structured tool gating).

This also explains afk-code's most striking limitation — it explicitly does
**not** relay tool calls or results, because doing so through a chat transport
hits rate limits. Our task-card timeline is only affordable because Slack's
streaming API updates one message in place rather than posting per event.

## What they have that we lack

Ordered by how much it hurts.

| Gap | afk-code | OpenClaw | Why it matters here |
|---|---|---|---|
| **Message chunking** | `chunkMessage()`, `MAX_MESSAGE_LENGTH = 4000` | `limits.ts` | Slack rejects oversized text outright. A long answer or big tool output currently fails the API call — the failure mode we already hit once with `streaming_mode_mismatch`. **Highest-value fix.** |
| **Send queue / rate limiting** | 100ms delay between chunks | queue + retry | We call `appendStream` once per assistant block with no pacing. A chatty turn can trip Slack's rate limits, and we have no retry. |
| **Interrupt** | `/interrupt` → Escape | — | No way to stop a runaway turn. Ours would need `AbortController` on the SDK query, not a keystroke. |
| **Markdown fallback** | falls back to unformatted on parse failure | `blocks-fallback.ts` | Malformed markdown from the model currently means a failed send rather than degraded rendering. |
| **Image/artifact output** | extracts images, uploads with path caption | `file-reference.ts` | Charts, screenshots, generated files are invisible today. |
| **Session listing/switching** | `/sessions`, `/switch`, auto-select single | — | We bind one session per thread implicitly, with no way to list, name, or re-point a thread. |
| **Model switching** | `/model opus\|sonnet\|haiku` | — | SDK equivalent is the `model` option; cheap to add. |
| **Compaction** | `/compact` | — | Long threads will eventually exhaust context with no user-facing control. |
| **Permission-mode toggle** | `/mode` → Shift+Tab | permission policies | SDK equivalent is `permissionMode` / `setPermissionMode` — e.g. switch to `plan` for read-only work. |
| **`/help`** | lists commands | — | No discoverability; the interface is currently undocumented in-product. |
| **Notification control** | echoes sent `disable_notification: true` | — | We now @-mention on approvals, but don't otherwise distinguish "needs you" from "progress noise". |
| **Diagnostics** | — | `doctor.ts` | Config/scope/auth mistakes surface as runtime failures. We burned real time tonight on exactly this (missing `im:history`). |
| **Config validation** | — | `config-schema.ts` | Ours is hand-rolled string checks. |
| **Delivery tracing** | — | `delivery-trace.ts` | Hard to debug "message didn't arrive" without it. |

## What we have that they don't

Not a victory lap — this is the part worth protecting when adding the above.

- **Native `agent_view` timeline.** Every other project predates it and simulates
  streaming with `postMessage` + repeated `update`. We use
  `startStream`/`appendStream`/`stopStream` with real task cards.
- **Tool-level approval gating** with three-way decisions (allow-once /
  always-allow / deny), which afk-code explicitly lacks ("does not support plan
  mode or form-based questions") and which OpenClaw implements only via
  classic Block Kit buttons.
- **Shared session store as a first-class feature.** A thread maps to a real
  session id and prints its own `claude --resume` command.
- **Third-party inference by construction** — inherits `~/.claude/settings.json`,
  so Bedrock/Vertex/Mantle work with no config here. This is the differentiator;
  neither peer documents it, and Anthropic's own Remote Control can't do it.
- **Sender + approver authorization** with fail-closed defaults.

## Recommended order

1. **Chunking + send queue + markdown fallback.** Three facets of one problem:
   we can't reliably deliver text. Everything else is unreliable until this is.
2. **Interrupt.** Safety-relevant; a runaway agent with shell access needs a stop.
3. **Scoped always-allow** (see README roadmap) — currently "always allow Bash"
   means unrestricted shell for the session.
4. **`/help`, `/sessions`, `/model`, `/mode`** — cheap, and make the thing usable
   by someone who didn't build it.
5. **Image/artifact output**, then **`doctor`**.
