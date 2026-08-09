# claude-slack-mirror vs Happy (happy.engineering)

A comparison against [Happy](https://happy.engineering) — "Remote Control for
Claude Code & Codex" ([slopus/happy](https://github.com/slopus/happy), MIT) —
the most successful project in the same problem space: *drive a coding agent
running on a machine you own, from somewhere else.*

Sources: happy.engineering docs (`how-it-works`, `features`, `security`, `faq`,
`comparisons/alternatives`, `versions/known-issues`), the `happy` npm package
README (`packages/happy-cli`), and the Happy (2) docs. Read against this repo's
`README.md` / `AGENTS.md` at commit `65ef906`.

## TL;DR

Both projects wrap the **Claude Agent SDK** around a session on **your** machine
and put a remote control surface in front of it. They diverge on one decision,
and almost everything else follows from it:

| | claude-slack-mirror | Happy |
|---|---|---|
| **Client** | Slack — an app you already have | Purpose-built iOS / Android / web app |
| **Transport** | Slack (Socket Mode), Slack is the relay | Own relay server, E2E encrypted |
| **Who can read your code in transit** | Slack (workspace admins, retention, export) | Nobody — relay sees ciphertext only |
| **Install for the user** | Nothing | App Store / Play / web + `npm i -g happy` |
| **Agents** | Claude Code | Claude Code, Codex, agy/Gemini, OpenClaw, any ACP CLI |
| **Scope** | Single operator, one host, ~4.2k LOC, 2 prod deps | Product: apps, daemon, relay, voice, monorepo |
| **Killer feature** | Native Slack **agent timeline**, third-party inference backends | Real mobile apps, push, voice, E2EE |

Happy is a product; this is a tool. The interesting question is not "who wins"
but **which parts of Happy's design are load-bearing lessons for this repo, and
which of this repo's choices Happy can't copy.**

## Architecture, side by side

```
csm:    Slack thread ──Socket Mode──► csm process ──Agent SDK──► ~/.claude/projects/<cwd>/<session>.jsonl
        (Slack hosts the UI and the relay; no server of ours anywhere)

Happy:  mobile app ──E2EE──► relay (api.cluster-fluster.com or self-hosted) ──E2EE──► happy CLI ──Agent SDK──► claude
        (we host the UI; the relay is deliberately dumb — "only 900 lines")
```

Three consequences worth naming:

1. **Happy needed a relay because phones and laptops can't reach each other.**
   Their docs are explicit: the relay exists to solve firewalls, and it stores
   encrypted blobs so a phone on a train can catch up on what it missed. We get
   both properties for free — Slack *is* the relay, Slack *is* the store, and
   Socket Mode is outbound-only so there are no ports to publish either.
2. **The price is confidentiality.** Happy's central claim is that "your code
   never leaves your devices unencrypted." Ours cannot be: every prompt, model
   response, tool call, diff and image passes through Slack in plaintext and
   lands in workspace retention/export. For a personal side project that is
   fine; for a regulated org it is the single biggest objection to this design,
   and it is unfixable without abandoning Slack as the surface.
3. **Both run the agent locally.** Neither rents you a cloud VM (that's the
   Terragon/Cursor camp, which Happy's own comparison page contrasts against).
   Happy (2), notably, *has* moved execution server-side — see below.

## Where the two designs actually differ

### Session model — the sharpest technical difference

`happy` wraps a session it owns: it starts Claude Code, mirrors it to the relay,
and gives you `happy resume <id>` plus a daemon that can spawn *new* sessions
remotely from the phone. Session identity lives in `~/.happy`.

We deliberately own nothing. `runner.ts` spawns a fresh `query({ resume })` per
Slack message with `settingSources: ["user","project","local"]`, writing into
the *same* `~/.claude/projects/<encoded-cwd>/<session>.jsonl` the CLI reads. A
thread is a pointer to a real Claude Code session id, and `claude --resume <id>`
picks it up in the terminal.

That buys interop Happy doesn't advertise — and costs us the whole
`docs/session-locks.md` problem, because a shared single-writer JSONL with no OS
lock is exactly the thing Happy avoided by owning the session. Our `end_turn` /
`midTurn()` interlock is the tax on that choice. It's a real differentiator (you
can be mid-conversation on the desktop and pick up in Slack in the same
transcript), but it's also the most fragile subsystem in the repo, and Happy
sidestepped it by construction.

**Where Happy is ahead:** the **daemon**. `happy daemon start` keeps a service
alive so you can *start* a session from your phone with no terminal open, and it
can list/manage machines. We can only drive sessions that exist in one
pre-configured `CSM_CWD` (or a per-thread `project <path>`), and we can't spawn
work on a machine that has no thread yet. Multi-session parallelism is likewise
a first-class Happy feature ("one working on your frontend while another handles
backend") where for us it's one thread ↔ one session with no cross-session view.

### Approvals

This is the one place we're clearly ahead of Happy v1.

Happy: "Allow/Deny prompts" for MCP tools and edits, with "Remember for this
session" and selectable permission mode per session. Their own CLI README admits
the `agy` backend has **no approval gate at all** (`agy --print` is one-shot), so
"default" mode there does not prompt.

Ours: a `canUseTool` gate in `default` mode with no allow rules (so nothing
bypasses the callback), three-way **Allow once / Always allow / Deny**, a
fail-closed timeout, a versioned fail-closed codec on the button payload, an
approver allowlist separate from the sender allowlist, and — the part nobody
else has — **command-scoped always-allow**: approving `git status` grants
`Bash(git)`, and a command containing `[;&|` `$(){}<>]` never offers the button
at all. `bypassPermissions` is deliberately not exposed as a mode.

If this project has a defensible security story despite the Slack-plaintext
problem, it is this one.

### Backends — re-examine the headline claim

Our README's stated reason to exist is third-party inference: Bedrock, Vertex,
Mantle, any Anthropic-compatible gateway, inherited from `~/.claude/settings.json`
because Anthropic's own `/remote-control` only speaks to `api.anthropic.com`.

Honest reading of Happy: `happy` also shells into your real `claude` (it depends
on `@anthropic-ai/claude-agent-sdk` and requires the `claude` CLI "installed &
logged in") and exposes `--claude-env`. So a Bedrock-pointed `claude` would very
likely work under `happy` too. **The claim to defend is not "only we support
Bedrock" — it's that we're built and tested for it** (env scrubbing in
`agentEnv()`, `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` passthrough,
`scripts/fake-provider.ts`, an explicit Bedrock setup path, `doctor`). Happy's
docs never mention Bedrock, Vertex, or a custom base URL; nothing suggests it's
tested or supported there.

Worth softening the README wording accordingly — the current phrasing invites a
one-line rebuttal.

### Surface features Happy has and we don't

- **Push notifications.** Slack notifies, but we don't distinguish "needs a
  human" from "progress noise" beyond the @-mention on approvals. Happy treats
  notification on state change as a headline feature with deep links.
- **Voice.** An ElevenLabs STT/TTS loop with its own Sonnet-backed conversational
  agent that turns rubber-ducking into a concrete prompt. Documented cost: ~$8/hr,
  loses context on long conversations — a prototype, but there's no analogue here
  and Slack huddles are not it.
- **Multi-agent.** Codex, agy, OpenClaw, and any ACP CLI. We are Claude Code only,
  and our whole session model (`.claude/projects` JSONL, `end_turn`) is welded to
  Claude Code's on-disk format.
- **File mentions, agent library sync, slash-command parity.** Happy syncs
  `~/.claude/agents/` to the phone with autocomplete. Our command surface is
  `help/sessions/model/mode/project/compact/stop` plus `/csm`.
- **Experimental OS-level sandbox** (`happy sandbox configure`,
  `@anthropic-ai/sandbox-runtime`). Our sandbox story is "run the whole bot in
  Docker", which is coarser and changes the toolchain the agent sees.

### What we have that Happy doesn't

- **Native Slack `agent_view` timeline** — real `chat.startStream` /
  `appendStream` / `stopStream` with task cards that advance
  `in_progress → complete/error`, plus a ticking thinking card. Every other
  Slack bridge simulates this with `postMessage` + `update`; Happy has no Slack
  surface at all.
- **Zero client install, and it lands where the team already is.** A thread is
  shareable, searchable, and archived by an org that already trusts Slack.
- **Attaching from inside a running session.** The `attach-slack` skill runs
  *in* the live session, reads `CLAUDE_CODE_SESSION_ID` + cwd, and POSTs to the
  bot's loopback control server — no terminal to switch to, no uuid to look up,
  no second launch, and the binding can only ever name a session that exists
  (which is why attach is deliberately CLI-only). Happy's nearest equivalent is
  `happy --resume <claude-uuid>` (Claude flag passthrough), run from a terminal
  with the uuid in hand. `happy resume <id>` is *not* it — that takes a **Happy**
  session id resolved against the relay; their remote-spawn story is the daemon,
  which only starts new sessions.

  **Not** a difference: what happens to the original process. Neither side kills
  it — we spawn a fresh `query({ resume })` per Slack turn (`runner.ts:166`) that
  exits when the turn ends, and Happy runs one long-lived wrapper next to your
  still-open terminal, which is exactly what its scanner is built for. Both add a
  second driver alongside the first.
- **Read-only mirror mode** (Slack token only, no model credentials) and bounded
  history backfill on attach.
- **Cross-surface interlock.** Note *why* we need one and they don't: our driver
  is ephemeral-per-turn, so there is no process of ours to interrogate and
  activity has to be inferred from the transcript (`end_turn`) plus PID-liveness
  claims. Happy's long-lived wrapper is the authority for its own side and only
  has to watch the other one. They hit the same problem and solved only the
  observation half: `runClaude.ts`'s "remote-mode session scanner" file-watches
  the JSONL to catch prompts *"because the user opened `claude --resume <id>` in
  a terminal next to the running Happy session"*, forwarding them to the app with
  content-based dedupe, plus a hook server for `--resume` session-id hand-offs.
  That is essentially our `SessionMirror`. What they have no analogue for is the
  contention half — no claim files, no `end_turn` gate, no deferral; the parallel
  terminal is treated as a read-only source of prompts. And their scanner only
  exists for a session Happy already owns.
- **Nothing of ours to host** — no account, no key exchange, no QR pairing, no
  relay to run or trust. But see below: that is not the same as "no third party
  in the path," and on the self-hosting axis it is strictly worse than Happy.
- **Command-scoped always-allow** (above).

## Who owns the renderer — the deepest divergence

Happy builds its own client. Ours is a Slack app. Almost every remaining
difference is downstream of that.

Their `how-it-works` doc gives contributors a standing instruction: *"Keep the
server dumb. Don't add server features. Put your logic in the mobile app where it
belongs… Do not build lots of logic into the CLI. Let the mobile app do the real
work."* Our distribution is the exact inverse — ~4.2k LOC of daemon and **zero**
lines of client. Happy (2) makes the cost visible: six of its seven packages
(`state`, `ui`, `app`, `web`, `desktop`, `gym`) are client-side.

What we buy by not owning the renderer: no app to build or ship to three
platforms, no store review, no install step, push/mobile/desktop/search/archive
for free, and a thread a teammate can be added to.

What we pay: we render inside someone else's product and inherit its
limits. Nearly everything in `limits.ts` and `timeline.ts` — fence-aware
chunking, the ~12,000-char *cumulative* stream ceiling and rollover,
`streaming_mode_mismatch`, the strip-markdown fallback, reopen-and-replay on
`message_not_in_streaming_state` — is tax on borrowing Slack's renderer. And the
ceiling is hard: no diff view, no file tree, no custom widgets, no voice UI.
Slack's `agent_view` timeline is a genuinely good fit (real streaming, task
cards, Block Kit approvals) and it is the reason this project renders better than
every prior Slack bridge — but it is the *whole* budget. Happy can render
anything it wants, because it wrote the surface.

### Self-hosting: the asymmetry runs against us

The "no service of ours" bullet above reads like an advantage and is partly the
opposite. **Happy's dependency is optional; ours is structural.** Their relay is
E2E encrypted, so it can be untrusted by design — and if that is not enough,
`HAPPY_SERVER_URL` points the CLI and the app at a server you run, described as a
two-minute setup of "only 900 lines." Happy (2) goes further: `npx happy2` is a
fully self-hosted workspace, and there is no hosted version at all.

Slack cannot be self-hosted. There is no configuration, no deployment, and no
amount of care on our side that removes a third party who sees every prompt,
response, tool call, diff, and image in plaintext, subject to workspace retention
and admin export. For a personal tool that is an acceptable trade; for anyone who
would reach for self-hosting, Happy answers the question and we cannot. This is
the single strongest argument against this project's architecture, and it should
be stated in the README rather than discovered.

## Happy (2) — the part worth reading twice

The same authors have since started [Happy (2)](https://github.com/slopus/happy2):
"a self-hosted, **Slack-like** workspace where people and coding agents build
together," pitched as "what would Slack be if agents came first." Their stated
reason: a phone remote is the wrong shape once you run several long agent tasks
whose output other people need to see — a shared workspace is the right one.

So the industry's convergence is on the chat-workspace surface this project
picked. But their v2 lands somewhere quite different:

- Execution moved **server-side**, one Docker/Podman container per chat — they
  explicitly name "work you genuinely want local, on your own machine, your
  fastest hardware" as the tradeoff they don't yet cover. That's our whole niche.
- **Desktop-only, deliberately** — no mobile app.
- They build the workspace (channels, docs, presence, plugins, roles); we borrow
  Slack's.

Nothing in Happy v1 or v2 targets "your existing Slack workspace, your existing
machine, your existing Bedrock-pointed `claude`." That's a real, narrow, unserved
seam — and narrow is the point for a single-operator tool.

## Risks Happy's experience surfaces for us

1. **Plaintext in Slack** is the objection that will end every enterprise
   conversation. Worth stating plainly in the README (with an honest
   "self-hosting doesn't fix this — Slack is the surface") rather than letting a
   reader discover it.
2. **macOS launchd + keychain.** Our README recommends a LaunchAgent because it
   "runs in your login session — which is what gives the spawned `claude` access
   to your keychain." Happy's CLI README asserts the opposite from experience: a
   LaunchAgent runs in an agent domain **detached from the GUI/Aqua session**, so
   the bundled `claude-agent-sdk` can't reach the keychain and fails with
   `401 terminated`, `duration_api_ms: 0` — their advice is to start the daemon
   from shell init instead, or export `CLAUDE_CODE_OAUTH_TOKEN` read from
   `~/.claude/.credentials.json`. We already tell people to set
   `CLAUDE_CODE_OAUTH_TOKEN` in `.env`, which is exactly their workaround, so we
   likely don't hit it — but the README's *explanation* of why launchd works is
   probably wrong, and the failure mode is worth naming in `doctor`.
3. **Silent auto-compaction.** Happy lists it under Known Issues: Claude Code
   compacts mid-session and the remote UI gives no indication, so the agent
   "starts to get confused" with no visible cause. We have a manual `compact`
   command but no surfacing of *automatic* compaction in the timeline. Same bug
   is waiting for us.
4. **Session-format coupling.** Our interlock reads `stop_reason` out of a
   private JSONL. Happy pays for its abstraction with a relay and a session store
   but is insulated from that file's schema. Any Claude Code change to the
   transcript format is a silent correctness bug for us (`midTurn()` fails open —
   to "idle, allow" — so it degrades toward races, not toward hangs).

## If we wanted to close the gap

Ordered by value per unit of work, given the single-operator scope:

1. **Notification tiering** — make "needs you" distinguishable from progress
   noise. Cheapest real UX win Happy has over us.
2. **Surface auto-compaction** in the timeline (issue #3 above) — small, and it
   fixes a confusing failure we will otherwise hit.
3. **Multi-session / remote spawn.** A `new <path> <prompt>` command that starts
   a session in a thread that has none is the daemon's core value without the
   daemon.
4. **README honesty pass** — soften the "only we do Bedrock" framing, state the
   Slack-plaintext tradeoff, fix the launchd keychain rationale.
5. **Don't chase** voice, multi-agent, or E2EE. Voice is a prototype even for
   them; multi-agent breaks the shared-transcript model that is our reason to
   exist; E2EE is impossible with Slack as the display surface.
