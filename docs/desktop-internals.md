# Claude Code Desktop internals (and what they mean for csm)

> **Status / provenance.** This is reverse-engineered from the Claude Desktop
> app bundle, version **1.26832.0** (macOS, `/Applications/Claude.app`), read
> only — the app was never modified. Findings come from the unpacked
> `app.asar` (Electron main-process chunks, minified then beautified). Identifier
> names are the app's own log strings and API paths; single-letter locals are the
> minifier's. Treat specifics as version-pinned: they can change release to
> release. Where a claim is inferred rather than directly quoted, it says so.
>
> Why this lives in the csm repo: Desktop's **Code** tab and csm are the same
> shape of program — two [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk)
> hosts writing the same on-disk transcript — so how Desktop solves (and doesn't
> solve) the single-writer problem is directly load-bearing on csm's
> [session interlock](../README.md#session-interlock-slack--desktop).

## TL;DR

- The Desktop **Code** tab is **not a webview of claude.ai/code**. It's native
  React over a main-process `LocalSessionManager` that drives sessions with the
  **bundled `@anthropic-ai/claude-agent-sdk` 0.3.222** — the same SDK csm uses
  (`^0.3.220`). Desktop's Code tab and csm are **siblings**, not client/server.
- Desktop reads and writes the **same transcripts** as the CLI:
  `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<encoded-cwd>/<session-id>.jsonl`.
  The docs' "each surface keeps separate session history" is true of Desktop's
  **sidebar metadata**, not the transcript on disk.
- Anthropic **does** have a session interlock — **server-side worker-epoch
  fencing** — but it arbitrates *who owns the cloud Remote Control stream*, not
  *who writes the local JSONL*. The local transcript has **no lock at all** in
  Desktop. That's the exact seam csm's advisory-claim interlock was built to
  cover, and Desktop covers it *less* than csm does.
- Desktop's main SDK session loads `settingSources: ["user","project","local"]`,
  so **csm's `PreToolUse`/`SessionStart` hook fires inside Desktop-hosted
  sessions** — the premise `src/hook.ts` relies on is real. Side-chat and
  summary forks use `settingSources: []` and skip the hook.
- Same `query()`, **opposite input model**: Desktop uses the SDK's **streaming
  input mode** (a long-lived query fed by a per-session `inputStream`), csm uses
  **single-message mode** (a fresh string-`prompt` query per turn, stitched by
  `resume`). That one choice is why Desktop has a warm pool and csm doesn't. See
  [§4.1](#41-streaming-input-mode-desktop-vs-one-shot-resume-csm).
- The SDK's short-lived, now-**removed** "V2 session" API was aimed exactly at
  the complexity this split turns on; csm's resume model already *is* the
  ergonomic V2 was chasing, and Desktop's `forkSession` use ruled V2 out anyway.
  See [§4.2](#42-the-road-not-taken-the-removed-sdk-v2-session-api).

## 1. What the Desktop app actually is

The Code tab is native React sharing Anthropic's design system, with a
main-process `LocalSessionManager` that drives sessions via the bundled
`@anthropic-ai/claude-agent-sdk` 0.3.222 — the same SDK csm uses (`^0.3.220`;
Desktop also bundles a `-future` dev alias pinned at `0.3.220-dev`).
Architecturally, Desktop's Code tab and csm are siblings: both are Agent SDK
hosts writing to the same on-disk store. Desktop resolves transcripts from
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<encoded-cwd>/<session-id>.jsonl`
— the docs' claim that Desktop keeps "separate session history" is true only of
its sidebar metadata, not the transcripts.

Concretely, `LocalSessionManager` (main-process, Electron):

- **Resolves the CLI project dir itself.** `resolveProjectDirForSession()` joins
  `app.getPath()` + `projects` and scans `~/.claude/projects/<encoded-cwd>/`,
  probing `<session-id>.jsonl` and classifying it `conversation | stub | empty |
  absent` — the same directory the CLI and csm use. It honors
  `CLAUDE_CONFIG_DIR` (its remote-cleanup shell helper literally runs
  `find -L "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects -name <id>.jsonl`).
- **Spawns the SDK per session** with `resume: <cliSessionId>`, `canUseTool`,
  `includePartialMessages`, and — crucially — a **live input stream**: Desktop
  uses the SDK's *streaming input mode* (an async-iterable `prompt` it pushes
  messages into over the life of the query), where csm passes a one-shot string
  `prompt` per turn. Same `query()` entry point, opposite input model; see
  [§4.1](#41-streaming-input-mode-desktop-vs-one-shot-resume-csm).
- **Imports CLI sessions on demand.** `listCliSessions()` + `importCliSession()`
  read a CLI transcript, sniff its `cwd` from the first ≤50 lines, register a
  Desktop session id (`ccd-…`) pointing at the *same* `<cliSessionId>.jsonl`,
  and resume it. Log line: `Imported CLI session <id> as Desktop session <id>`.
  So a session your csm bot (or a bare `claude`) created can be pulled into
  Desktop and resumed against the shared file.

### Two spawn paths, only one loads your settings

This distinction matters for csm because csm's interlock is a Claude Code **hook**
wired into `~/.claude/settings.json`, and a hook only runs if the session loads
user settings.

| Spawn path | `settingSources` | Loads csm's hook? |
|---|---|---|
| **Main interactive session** (the real driver) | `["user","project","local"]` | **Yes** — with `env`, `canUseTool`, `allowDangerouslySkipPermissions`, MCP/plugins |
| **Side chat** (lightweight fork, `persistSession:false`, `forkSession:true`) | `[]` | No — `mcpServers:{}`, `strictMcpConfig:true`, preset system prompt |
| **Transcript summary / recap / PR-writer forks** | `[]` (no tools) | No |

**Implication for csm:** the interlock hook `src/hook.ts` genuinely executes
inside Desktop's main session (it "runs inside BOTH the desktop's session and the
bot's SDK sessions — both load user settings", exactly as the hook's own comment
claims). But Desktop's side-chats and summary forks bypass it — they don't touch
the main transcript either (`persistSession:false`), so that's consistent, not a
gap.

## 2. How a local session reaches your phone: the "CCR" bridge

Internally the Remote Control machinery is called **CCR** (log prefixes
`[sessions-api]`, `[remote-control]`, `[bridge:repl]`, `CCRClient`). Desktop
speaks the identical protocol to `claude remote-control`:

1. **Register a bridge environment** — `POST /v1/environments/bridge` with
   `machine_name`/`directory`, returns an `environment_id` (this is the
   `env_01…` in the `claude rc` / claude.ai URL).
2. **Long-poll for work** — `GET /v1/environments/{id}/work/poll`, then
   `…/work/{workId}/ack` and `…/work/{workId}/stop`.
3. **Mirror eligible local sessions outbound** — `isOutboundCCREligibleSession()`
   pre-allocates a cloud session id (`cse_…`) per session and pushes events up so
   the account-wide session list (Desktop sidebar, claude.ai/code, mobile) all
   see it. There's an explicit **outbound-only** mode with the user string
   *"This session is outbound-only. Enable Remote Control locally to allow
   inbound control."* — a first-party analog of csm's read-only mirror.
4. **Handshake per session** — `POST /v1/code/sessions/{id}/bridge` returns
   `{ worker_jwt, api_base_url, expires_in, worker_epoch }`.

Inbound remote commands are refused without a valid **Trusted Devices** signature:
*"Remote Control received a `<kind>` without a valid device signature … and will
not execute it."*

### Why your rc-started session showed up in Desktop

Two independent mechanisms, both confirmed:

- **The shared account session list.** Because Desktop registers with the same
  CCR backend and lists `cse_…` sessions for the account, any Remote Control
  session — including one your `claude rc` server created and claude.ai/code
  attached to — appears in Desktop's Code sidebar the same way it appears on your
  phone.
- **CLI import.** Independently, `importCliSession()` can adopt the on-disk
  transcript and resume it with Desktop's own SDK process.

The first makes Desktop a *remote client* of the rc-hosted session (fine). The
second makes Desktop an *independent local writer* of the same file (the
problem). Nothing in the code forces you down only the first path.

## 3. The interlock, precisely: epoch fencing vs. the unguarded transcript

Anthropic's interlock is a **monotonic fencing token** at the cloud layer:

- The bridge handshake issues a **`worker_epoch`**. Every `PUT /worker`,
  heartbeat (`POST …/worker/heartbeat`), event write, and delivery report carries
  it.
- When a second worker registers for the same bridge session it gets a **higher**
  epoch; the server then answers the older worker's next request with **HTTP 409**
  and the client tears itself down. The log strings are unambiguous:
  `Epoch mismatch (409), invoking onEpochMismatch handler`,
  `CCR v2: epoch superseded (409) — closing for poll-loop recovery`
  (WebSocket close code **4090**), `cli_worker_epoch_mismatch`.

This is a clean, correct design — **for arbitrating who serves the remote
clients** (who owns the SSE/stream to your phone). It is *not* a lock on the
JSONL. I found **no** file lock, advisory claim, PID check, or "session in use by
another process" gate anywhere in Desktop's local session path (`.lock` in the
bundle is `flock` HTTP-verb enums, Cargo/yarn lockfiles, and a Computer-Use UI
mutex — nothing on transcripts). So:

- If Desktop imports/resumes a session that `claude rc` (or the CLI, or csm) is
  also hosting, **two SDK processes append to the same `<id>.jsonl`** — exactly
  the interleaving `docs/en/sessions` admits for "the same session in two
  terminals."
- The epoch 409 can make it *look* arbitrated — one side's **remote bridge** dies
  cleanly — while both processes keep **writing the local file**, because those
  are different layers.

**The comparison, stated plainly:**

| Layer | Anthropic (Desktop / rc) | csm |
|---|---|---|
| Cloud stream ownership | **Solved** — server-arbitrated `worker_epoch`, 409-fences the loser | N/A (csm has no cloud stream) |
| Local transcript writer | **Unguarded** — no lock, relies on surfaces staying apart | **Guarded** — advisory PID-checked claim files + `midTurn()` `end_turn` gate |

csm solved the half Anthropic left open; Anthropic solved a half csm doesn't
have. Neither is strictly stronger — they guard different resources.

### A design csm could borrow

Epoch fencing is a stronger *pattern* than TTL'd advisory claims: a superseded
writer is **affirmatively rejected on its next write** rather than merely warned,
so there's no residual double-write window (csm's documented "same poll window"
race). csm has no server, but the bot's own session store
(`~/.claude-slack-mirror/threads.json`) could act as the single authority —
issue a monotonically increasing epoch per `(session, surface)` claim and have
the `PreToolUse` hook refuse (exit 2) when it holds a stale epoch. That converts
csm's presence/activity heuristic into a true fencing token for the case where
both writers are the *bot's own* surfaces. It does **not** help against Desktop,
which never checks any such token — against Desktop, activity-gating remains the
only available lever.

## 4. Desktop's resource model (the real "Capacity" analog)

The `claude rc` banner's `Capacity: 3/32` is a **cloud-side** cap on concurrent
bridge sessions (`--capacity`, default 32). Desktop has a *different*,
**local** resource governor that's worth contrasting with csm's model:

- **Warm process pool.** Desktop keeps SDK subprocesses *warm* between turns
  (`warmLifecycle`, idle timeout **900 s = 15 min**, paused when the session's
  window is hidden). This is the opposite of csm, which spawns a **fresh
  `query({resume})` per Slack message and tears it down** — no pool, no warmth,
  no eviction needed.
- **Governor cap.** A `CliGovernor` caps live SDK processes at
  **`max(6, floor(totalRAM / 3 GB))`** and, under memory pressure, evicts the
  **LRU idle** session by **pausing** it (never killing — a paused session just
  resumes from the shared transcript later). It explicitly **won't evict a
  session with Remote Control enabled**, or one with live background tasks / cron
  / loop wakeups.
- **`CLAUDE_CODE_HOST_SESSION_ID`** and (when the sessions bridge is on)
  `CLAUDE_CODE_ORGANIZATION_UUID` / `CLAUDE_CODE_ACCOUNT_UUID` /
  `CLAUDE_CODE_USER_EMAIL` are injected into the SDK subprocess env. csm, by
  contrast, *scrubs* ambient `CLAUDE_*`/`ANTHROPIC_*` on spawn — a reminder that
  the two hosts make opposite choices about env inheritance.

The takeaway: Desktop optimizes for **many warm, long-lived local sessions**
under a memory budget; csm optimizes for **stateless, one-shot turns** with a
hard `end_turn` gate. Desktop's pause-don't-kill eviction is, incidentally, the
same conclusion csm reached when it removed its `takeover` SIGTERM — killing a
peer's session process is pointless when the transcript is shared and resumable.

### 4.1 Streaming input mode (Desktop) vs. one-shot resume (csm)

The warm-pool-vs-stateless split above isn't a tuning choice — it falls out of
how each host feeds the SDK. The `@anthropic-ai/claude-agent-sdk` `query()` takes
its `prompt` in one of two shapes:

- **Single-message mode** — `prompt` is a `string`. One query, one turn; the
  process is expected to finish.
- **Streaming input mode** — `prompt` is an `AsyncIterable<SDKUserMessage>` the
  host pushes messages into over the life of the query, so one long-lived query
  spans many user turns.

**Desktop uses streaming input mode.** `LocalSessionManager` holds a per-session
`inputStream` and drives the query with it (teardown paths call
`c.inputStream?.done()`); the query stays open, which is precisely what there is
to keep *warm* and to *pause* rather than kill.

**csm uses single-message mode.** `runTurn()`
([`src/session/runner.ts`](../src/session/runner.ts)) is typed
`input: { prompt: string; resumeSessionId?: string }` and calls
`query({ prompt: input.prompt, options: { resume: resumeSessionId, … } })`.
Continuity comes entirely from the `resume` option pointing at the shared
transcript — **not** from a persistent input stream. Each Slack message is a
brand-new query that runs to completion and exits.

Consequences of csm's choice, all visible in the code:

| | Desktop (streaming input) | csm (one-shot resume) |
|---|---|---|
| Query lifetime | Long-lived, spans turns | One per turn, torn down |
| Warm pool / eviction | Yes (`warmLifecycle`, governor) | None — nothing to keep warm |
| Mid-turn message injection | Push into `inputStream` | Not possible — a new message is a new query (queued behind the thread lock) |
| Interrupt | Stream control message | Out-of-band: `stop`/`interrupt` runs *before* the per-thread turn lock so it isn't queued behind what it cancels |
| Images | Streamable as message content blocks | Downloaded and referenced in the string `prompt` |
| Lifecycle hooks | Fire normally | csm notes the SDK may not run them "for a programmatic query", so it *also* `acquire()`s its claim directly (runner.ts) |

So csm is **streaming *output*, not streaming *input***: it iterates
`for await (const message of response)` to stream the assistant into Slack's
timeline, but feeds a fresh string prompt in and lets the query end. That single
decision is why csm needs no governor, no warm-process cap, and no
pause-don't-kill logic — and why it leans on `resume` + the `end_turn` interlock
instead of a live input stream to stitch turns together.

### 4.2 The road not taken: the removed SDK "V2 session" API

There was almost a third option, and its short life explains *why* the §4.1 split
exists at all. Agent SDK **0.2.x** shipped an experimental session API —
`unstable_v2_createSession()` / `unstable_v2_resumeSession()` /
`unstable_v2_prompt()`, returning an `SDKSession` with `send()` / `stream()` /
`close()`. Its stated purpose was to **remove "the need for async generators and
yield coordination"** so that "each turn was a separate `send()`/`stream()`
cycle." Anthropic then **removed it in 0.3.142**
([docs, now a tombstone](https://code.claude.com/docs/en/agent-sdk/typescript-v2-preview)),
with the migration notice: use `query()` with **either** an
`AsyncIterable<SDKUserMessage>` **or** `options.resume`. Those two fallbacks are
exactly Desktop's path and csm's path.

The thing V2 was trying to make ergonomic is precisely the cost Desktop pays and
csm dodges. The removed docs' own V1 comparison spells it out: to do multi-turn
in streaming input mode you must hand-write an `async function* createInputStream()`
and "coordinate when to yield next message" — which is the `inputStream` Desktop's
`LocalSessionManager` maintains by hand. So:

| | Input model | Multi-turn ergonomics | Status |
|---|---|---|---|
| **V1 streaming input** (Desktop) | `AsyncIterable` you push into | Manual generator + yield coordination | Supported; the hard path |
| **V1 resume** (csm) | Fresh `query({prompt: string, resume})` per turn | Each turn an independent call; no generator | Supported; the easy path |
| **V2 session** (nobody) | `session.send()`/`session.stream()` | Separate send/stream cycle, no generator | **Removed at 0.3.142** |

Two things fall out of this:

- **csm and V2 were chasing the same goal from opposite directions.** V2's pitch —
  "each turn a separate cycle, no async-generator coordination" — is *already*
  what csm gets from process-per-turn + `resume`. Put the removed
  `createSession/send/stream/resumeSession(id)/close` next to csm's "spawn
  `query({prompt, resume})`, iterate, exit" and they're the same mental model;
  csm just reached it on the primitive that survived. When V2 was deleted, csm had
  nothing to migrate — it was already on `options.resume`.
- **Desktop couldn't have used V2 even when it existed.** V2 explicitly **did not
  support `forkSession`**, and Desktop's side-chats spawn with `forkSession: true`
  ([§1](#1-what-the-desktop-app-actually-is)). Forking is V1-only, so a host that
  forks is pinned to V1 streaming input — and Desktop hand-rolled the persistent
  session layer (`inputStream` + `send` + `inputStream?.done()` as close) that
  `SDKSession` would have handed it for free.

Neither host ever ran V2 regardless: V2 lived only in 0.2.x, and both Desktop
(0.3.222) and csm (`^0.3.220`) are 0.3.x. The lasting relevance is the framing —
the SDK team tried to paper over the persistent-session complexity, pulled the
patch, and left the two primitives these two projects each bet on.

## 5. Open questions / not yet verified

- **Does Desktop ever *decline* to import/resume a session that has a live
  foreign claim?** No evidence it reads any claim file; assumed no.
- **Trusted Devices signature scope.** Confirmed inbound commands require a device
  signature, but the exact attestation flow (`X-Trusted-Device-Token`,
  `untrusted_device` 403 → enroll → retry) wasn't traced end to end.
- **Fidelity of the epoch fence under network partition.** The client retries with
  a fresh token on 401 and self-heals heartbeats; whether two writers can briefly
  both believe they hold the current epoch during a partition is unverified.
- All of the above is bundle **1.26832.0**. Re-check against the installed version
  before relying on any specific string, path, or constant.
