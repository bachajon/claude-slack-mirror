# Collisions & session locks

How claude-slack-mirror keeps two drivers from corrupting one session — when you
attach Slack to a session you also have open on the desktop or in a terminal.

## The problem

A Claude session is a linear JSONL transcript on disk
(`~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`, plus a summary sidecar).
Every driver — the Agent SDK the bot uses, and the `claude` the desktop app or a
terminal runs — **reads that file and appends to it**. There is no OS-level lock.

So if the Slack bot drives `--resume <id>` while the desktop is also live on the
same `<id>`, both append concurrently and the transcript interleaves or loses
turns. It's a **concurrent-write race**, and it's bidirectional — it doesn't
matter which side started the session.

Two facts make it tractable:

1. It only bites when **two drivers are *actively* writing at the same time**. An
   idle-but-open tab that isn't running a turn can't clobber anything.
2. Both surfaces load `~/.claude/settings.json` (the desktop runs with
   `--setting-sources=user,project,local`; the bot sets `settingSources:
   ["user","project","local"]`). So **one hook installed there runs in both**.

That's the whole design: a hook that runs in every session, records who's driving
what, and refuses to start a turn on a session another surface is actively driving.

## The mechanism

### Claim files

Each active driver writes one small claim file per `(session, surface)` under
`~/.claude-slack-mirror/session-locks/` (override with `CSM_LOCK_DIR`):

```
<session-id>__slack.json
<session-id>__desktop.json
```

```jsonc
{
  "sessionId": "47d3…",
  "surface": "slack",        // or "desktop"; from CSM_SURFACE, default "desktop"
  "pid": 4496,               // the session process
  "startedAt": "Fri Jul 31 18:02:03 2026",  // process start time, defeats PID reuse
  "cwd": "/Users/me/proj",
  "acquiredAt": "2026-07-31T22:02:03.000Z",
  "lastActivity": "2026-07-31T22:07:11.000Z"
}
```

Writes are atomic (temp file + `rename`), so a half-written claim is never read.

### Surface identity

A driver knows which surface it is from `CSM_SURFACE`. The bot injects
`CSM_SURFACE=slack` into the agent's environment (`src/session/runner.ts`); a
desktop/terminal session has no such variable and defaults to `"desktop"`.

### Liveness — PID first, TTL only as a backstop

"Is this claim still held?" is answered by **process liveness**, not a timer
(`src/session/lock.ts` → `liveOrNull`):

1. `kill(pid, 0)` — is the process still alive? (crash/exit ⇒ auto-reclaimable)
2. `startedAt` still matches `ps -o lstart` for that pid? (defeats **PID reuse**
   after a crash, where the OS hands the number to an unrelated process)
3. `lastActivity` within a **generous 45-minute** backstop window.

PID liveness is the primary signal on purpose. It self-heals on a crash *and*
correctly keeps an **idle-but-open** session claimed (the process is still alive,
even if it's not writing). A short, event-renewed TTL would do the opposite: hooks
are **event-driven** — there is no heartbeat between events — so a short TTL would
falsely expire an idle tab and invite the very clobber we're preventing. The TTL
here is only insurance against the PID-reuse / hung-process edge.

### Enforcement — the hooks

`dist/hook.js` is wired into four events in `~/.claude/settings.json`
(see [`examples/settings.hooks.json`](../examples/settings.hooks.json)):

| Event | Subcommand | Effect |
| --- | --- | --- |
| `SessionStart` | `start` | Record/refresh this surface's claim. |
| `SessionEnd` | `stop` | Release this surface's claim. |
| `UserPromptSubmit` | `check` | If the *other* surface holds a live claim → **block the turn**; else refresh our claim and allow. |
| `PreToolUse` (`Edit\|Write\|NotebookEdit`) | `check` | Same check before a write, in case the other surface grabbed the session mid-turn. |

"Block" is a non-zero (exit 2) hook result with the reason on stderr — Claude Code
blocks the prompt (or the tool) and shows the message. Set `CSM_LOCK_MODE=warn` to
downgrade from blocking to advisory: instead of blocking it injects an
`additionalContext` warning and lets Claude decide (it usually pauses and asks you).

The bot **also** claims/releases in-process around each turn
(`src/session/runner.ts`, keyed on its own pid, released in a `finally`). That's
belt-and-suspenders: the desktop sees the bot even if the SDK doesn't fire
lifecycle hooks for a programmatic query.

### Scope: per-turn

The bot holds its claim only for the **duration of a turn** (acquired when the
turn starts, released when it ends). Between Slack turns the session is free for
the desktop. Since the clobber is a concurrent-*write* race and Slack turns are
short, per-turn exclusion is sufficient. The desktop's claim, by contrast, lives
as long as its tab is open — but see the two-signal gate below: an *open* tab
alone doesn't stop Slack, only an *actively mid-turn* one does.

### The bot's gate: activity-based, not presence-based

> **Two enforcement paths, two policies.** The `check` **hook** above blocks on
> *presence* (`conflict()` alone). The **bot's own gate** described here is
> stricter about when it defers: it also checks *activity* (`midTurn()`). They can
> disagree — the hook may block a turn on an idle-but-open tab that the bot's gate
> would have allowed.

Two drivers only corrupt the transcript when **both are mid-turn at the same
time**. So when a Slack message arrives for a session another surface is attached
to, the bot defers **only if** that surface holds a live claim (`conflict()`)
**and** is actively mid-turn (`midTurn()` — the shared transcript's last
assistant message has *not* reached `end_turn`). See
[the README's Session interlock section](../README.md#session-interlock-slack--desktop)
for the `end_turn` details.

- **Other surface mid-turn** → the bot posts a `⏳ … is mid-turn … send again once
  it's idle` notice and doesn't run (`src/slack/app.ts`). Nothing is killed — the
  old SIGTERM `takeover` eviction was removed.
- **Other surface idle (or absent)** → the bot **takes the next turn**. The
  desktop resumes the same session and picks up those turns when the human
  returns. An open-but-idle desktop tab does **not** make the Slack thread
  read-only.

The thread also mirrors throughout, and shows a `🖥️ <surface> · thinking` card
while the other surface is the one driving.

## Install

The hook binary installs and validates itself — it computes its own absolute
path and merges into `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`) without
disturbing existing hooks or other keys, and it's idempotent.

```bash
npm run build
node dist/hook.js install               # block mode (hard interlock)
node dist/hook.js install --mode warn   # advisory: inject a warning, don't block
node dist/hook.js doctor                # validate: exits non-zero if not healthy
node dist/hook.js uninstall             # remove only our entries
```

`install` writes a timestamped `settings.json.bak-…` before changing anything and
runs `doctor` afterward. `doctor` checks the four hook entries point at this
binary with the right subcommands/matcher, that the binary exists and runs, and
that the lock dir is writable. Manual wiring is still possible via
[`examples/settings.hooks.json`](../examples/settings.hooks.json).

Other checks:

```bash
npm run test:locks                                   # unit self-check
node dist/hook.js list                               # live claims, one per line
```

Environment knobs: `CSM_LOCK_DIR` (claim directory), `CSM_LOCK_MODE=warn`
(advisory instead of blocking), `CSM_SURFACE` (surface tag; the bot sets `slack`).

## Precondition & limitations

- **Only fires when both surfaces target the same `sessionId`** — i.e. you
  attached Slack to a session you also drive on the desktop. If the bot drives its
  own session ids, there's nothing shared to police and this never triggers.
- **Advisory, single-machine, best-effort.** There's a small TOCTOU window (both
  sides could pass `check` in the same instant). It closes the practical gap — a
  desktop turn running for seconds while you fire a Slack prompt — not a
  hard distributed mutex. Cross-machine coordination would need a shared backend.
- **Fails open.** Any error in the hook exits 0 (allow) — a guard bug must never
  wedge a session. The cost is that a broken guard silently stops guarding; check
  `node dist/hook.js list` if in doubt.
- **Hook latency.** Node startup adds ~50–100 ms per hook (vs. a compiled binary's
  ~5 ms). Fine for `SessionStart`/`UserPromptSubmit`; `PreToolUse` is scoped to
  `Edit|Write|NotebookEdit` so it doesn't fire on every read.
- **Long turns.** A single turn running past the 45-minute backstop can let the
  claim lapse. Rare; raise `STALE_TTL_MS` if your turns run longer.
