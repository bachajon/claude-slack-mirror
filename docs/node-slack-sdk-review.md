# node-slack-sdk review

> Research for [issue #9](https://github.com/bachajon/claude-slack-mirror/issues/9):
> does [`slackapi/node-slack-sdk`](https://github.com/slackapi/node-slack-sdk)
> (or Bolt on top of it) already provide the approvals logic and gating this
> repo implements, and where could we use more of the SDK vs. where are we
> genuinely novel?
>
> Verified against the **installed** packages (`@slack/bolt` 5.0.0,
> `@slack/web-api` 8.0.0, `@slack/socket-mode` 3.0.0, `@slack/types` 3.0.0) and
> the upstream repos/docs as of **2026-08**.

## TL;DR

1. **We already build on node-slack-sdk.** Bolt is a thin layer over
   `@slack/web-api` + `@slack/socket-mode`; every `client.chat.*` call in this
   repo *is* node-slack-sdk. The question is only about overlap, not adoption.
2. **The approval/gating stack is novel.** Neither node-slack-sdk nor bolt-js
   has any human-in-the-loop primitive — no approve/deny card helper, no
   "await a button click" promise, no action dedupe, no scoped "always allow"
   memory. The SDK gives generic Block Kit + `app.action()`; everything in
   `src/approval/`, `src/slack/blocks.ts`, and `src/slack/encoding.ts` is ours,
   and nothing upstream is on a path to replace it.
3. **Two pieces of `Timeline` duplicate the SDK and one is stale on v8**: the
   hand-rolled 429 retry re-implements what `WebClient` already does by
   default, and its rate-limit error-code string match broke silently in
   web-api v8 (code renamed). See [Findings](#findings-in-our-code).
4. **The SDK's `ChatStreamer` is not a replacement for `Timeline`** — it's a
   small buffer/lazy-start wrapper with none of the behavior that makes long
   agent turns survive (rollover, stale-stream reopen, markup degradation,
   ordered queue, pacing).
5. Everything else that looks like it *should* be an SDK feature — markdown
   chunking, per-channel pacing, offline catch-up, stream length limits — is
   confirmed absent upstream and is on the caller (us) by design.

## What the SDK provides (and we correctly use)

| SDK feature | Where we use it |
|---|---|
| Socket Mode transport, event/action/command routing, 3s `ack()`, signature handling | `App` in `src/slack/app.ts` — `app.event`, `app.action`, `app.command` |
| `chat.startStream` / `appendStream` / `stopStream` (web-api ≥ 7.11.0), `chunks` incl. `task_update` timeline cards (≥ 7.14.0) | `Timeline` calls these raw methods; `AnyChunk`/`AnyBlock` types from `@slack/types` |
| `files.uploadV2` (three-step external upload dance) | `uploadArtifactToSlack` |
| `assistant.threads.setStatus` | best-effort "is thinking…" in `app.ts` |
| Automatic retry with backoff (`retryConfig`, default `tenRetriesInAboutThirtyMinutes`) and automatic 429 handling — the internal `p-queue` pauses for `Retry-After` and retries transparently unless `rejectRateLimitedCalls: true` | implicit on every `client.*` call |

We are on the current majors across the board (Bolt 5 / web-api 8 / socket-mode
3, all released 2026-07), so there's no version gap to close.

## The headline answer: approvals and gating

Confirmed **absent** from node-slack-sdk, bolt-js, the official
`bolt-js-assistant-template`, and Slack's AI-apps docs:

- any pre-execution approval primitive (post a card, block until a human
  decides, fail closed on timeout);
- any promise-that-resolves-on-interaction helper — `app.action()` is
  fire-and-forget, and double-click dedupe is explicitly on the app
  (bolt-js issue #822);
- any permission memory, let alone command-scoped narrowing
  (`permissionScope()` granting `Bash(git)` rather than all of `Bash`, and
  refusing to remember anything containing shell metacharacters);
- any approver authorization (anyone who can see a Slack button can press it —
  our allowlist check in the action handler is the only gate);
- fail-closed payload encoding (`encoding.ts`: malformed button values decode
  to `null`, never to a partial approval).

Slack's first-party AI surface (announced 2025-10 onward) covers *display*:
streaming text, task/plan progress cards, status, suggested prompts, feedback
buttons. The task cards are explicitly non-interactive progress UI. Approval
gating for agent tool calls remains hand-rolled Block Kit everywhere in the
ecosystem (e.g. Vercel's Slack agent template does the same thing in app code).

So for the issue's core question: **nothing in the SDK replaces
`ApprovalRegistry` + `approvalBlocks` + the `canUseTool` bridge, and this layer
is the novel part of the repo** — together with the session interlock, which
isn't a Slack concern at all.

## Module-by-module overlap map

| Ours | SDK equivalent | Verdict |
|---|---|---|
| `approval/registry.ts` — pending-approval state machine, timeout fail-closed, scoped always-allow, multi-question accumulation | none | **novel** |
| `slack/blocks.ts` — approval cards, AskUserQuestion option buttons, resolved-card re-render | generic Block Kit types only | **novel** |
| `slack/encoding.ts` — versioned, fail-closed button payloads | none (`action.value` is a bare string) | **novel** |
| `slack/timeline.ts` — ordered send queue, 120ms pacing, rollover at ~12k chars, stale-stream reopen, plain-text degradation | `ChatStreamer` (buffer + lazy start only); WebClient retry/429 handling | **partial overlap** — see below |
| `slack/limits.ts` — fence-aware `chunkText`, measured `MAX_STREAM_CHARS` | none — no splitter, no length tracking; limits are documented but unenforced client-side | **novel** (and required) |
| `catchUp()` — offline reconciliation via `conversations.replies`, report-don't-execute | none — Socket Mode documents no delivery guarantee and offers no replay | **novel** |
| sender + approver allowlists | none — authorize middleware exists for *installs*, not per-user command gating | **novel** |
| graceful shutdown (deny pending approvals, finalize open streams/cards) | none | **novel** |
| raw `app.event("message")` routing, `channel_type === "im"` filtering | Bolt `Assistant` class (legacy `assistant_view` only) | **correct non-use** — it's the sanctioned agent_view pattern; see below |
| manual `conversations.replies({ limit: 50 })` | `client.paginate()` async iterator | minor adoption candidate |

### Why `ChatStreamer` doesn't replace `Timeline`

`client.chatStream()` (web-api ≥ 7.11.0) buffers `markdown_text` in memory
(default 256 chars), lazily calls `startStream` on first flush, and tracks
`ts`/state. That's the entire feature. Verified against the installed source
and upstream `chat-stream.ts`:

- **No rollover.** A stream that accumulates past the per-message ceiling
  (~12k chars, measured in `scripts/probe-limits.ts`) just starts failing with
  `msg_too_long`. `Timeline` closes and reopens a fresh message.
- **No stale-stream recovery.** Slack closes idle streams server-side;
  `ChatStreamer` would throw `failed to append stream` where `Timeline`
  reopens and replays the batch.
- **No degradation path** for `invalid_blocks`/markup rejections.
- **No ordering guarantee across concurrent callers** and no per-channel
  pacing (the SDK's queue caps *concurrency*, default 100 — it does not pace
  a chatty single channel).
- Its buffering is also mildly wrong for us: task-card updates flush
  immediately but text sits until 256 chars accumulate, which would make tool
  cards visibly outrun the prose around them.

Adopting it would delete ~30 lines and lose four behaviors we hit in practice.
Not recommended. Same for Bolt's `sayStream()` (4.7.0), which is just
`chatStream()` with channel/thread prefilled from an assistant-thread context
we don't have in plain DM threads.

### Why the Bolt `Assistant` class doesn't fit — it's for the legacy surface

`Assistant` routes `assistant_thread_started` / `assistant_thread_context_changed`
/ user messages and injects `setStatus`, `setTitle`, `setSuggestedPrompts`,
`sayStream` — but it targets the **legacy `assistant_view`** experience (the
AI-apps split-view side panel with per-thread suggested prompts and separate
Chat/History tabs). Slack replaced that with the **`agent_view` "Agent
messaging experience"** ([changelog 2026-06-30](https://docs.slack.dev/changelog/2026/06/30/agent-messages-tab/)):
agent DMs look like a normal Messages tab, threads appear in a timeline above
the composer, and suggested prompts move to the top of the tab. The switch is
one-way, new apps can only use `agent_view`, and `assistant_view` "will
eventually be deprecated."

The Bolt docs are explicit that the `Assistant` class handles the legacy
experience only, there is no `Agent`-class replacement, and the sanctioned
agent_view pattern is exactly what this repo already does: raw
`app.event("message")` + `app_home_opened` subscriptions, `message.im`, no
`assistant_thread_*` events ([using-the-assistant-class](https://github.com/slackapi/bolt-js/blob/main/docs/english/concepts/using-the-assistant-class.md),
[adding-agent-features](https://github.com/slackapi/bolt-js/blob/main/docs/english/concepts/adding-agent-features.md),
[developing-agents migration checklist](https://docs.slack.dev/ai/developing-agents/)).
Our `manifest.json` already declares `features.agent_view` — we are on the new
surface, not behind it.

What we *don't* yet use from the agent_view toolkit (all still served by
`assistant.threads.*` with the `assistant:write` scope we already have):

- **`assistant.threads.setTitle`** — the documented pattern for bot-initiated
  threads: `chat.postMessage`, then `setTitle` on the returned `ts`, so the
  thread renders with a title in the Messages-tab timeline. Our attach flow
  already has the session title in hand; one API call per attach.
- **`assistant.threads.setSuggestedPrompts`** — under agent_view these are
  tab-level (no `thread_ts`), pinned above the composer; could offer
  `sessions` / `help` as starter prompts.
- **`setStatus` `loading_messages`** rotation; the changelog also notes
  setting a status now auto-opens the thread. (Our comments claiming
  `setStatus` renders only in the assistant pane predate agent_view and may
  be stale — worth a live re-test.)

## Findings in our code

Two concrete items fell out of checking our hand-rolled layers against what the
SDK already does:

1. **`Timeline`'s 429 retry is redundant and half-dead on v8.**
   `retryDelayMs()` in `src/slack/timeline.ts` matches
   `e.code === "slack_webapi_rate_limited"`, but web-api v8 renamed the code to
   `slack_webapi_rate_limited_error` (`ErrorCode.RateLimitedError`), so that
   branch no longer fires. It's latent rather than harmful because the branch
   was already unreachable in the default configuration: `WebClient` with
   `rejectRateLimitedCalls: false` (our setup) never surfaces a 429 — it pauses
   its internal queue for `Retry-After` and retries transparently, and its
   `retryConfig` also covers transient transport errors. The transient
   *platform*-error branch (`internal_error` etc. inside an `ok: false` body)
   is the only part the SDK does not retry. The honest simplification is to
   keep pacing + ordering + that platform-error branch and delete the
   rate-limit branch, or pin the enum via `ErrorCode` imports instead of
   string literals.
2. **`catchUp()` could use `client.paginate()`** instead of a single
   `conversations.replies` call capped at `limit: 50` — a thread that
   accumulated more than 50 messages while the bot was down currently
   under-reports. Small, real, optional.

## What's novel here, specific to LLM/agent Slack bots

For the issue's second question — what this repo implements that the SDK has no
notion of:

- **The entire approval pipeline**: `canUseTool` → registry → Block Kit card →
  allowlisted click → promise resolution → `PermissionResult`, with timeout
  fail-closed and truthful timeout-vs-denial messaging back to the model.
- **Command-scoped permission memory** with metacharacter refusal — a policy
  decision the SDK could never make for us.
- **`AskUserQuestion` as Slack UI**: option buttons carrying answers through
  button values, multi-question accumulation, free-text fallback routed around
  the turn lock.
- **Stream survivability for long agent turns**: measured rollover ceiling,
  fence-aware chunking, stale-stream reopen, markup degradation.
- **Offline catch-up that reports rather than executes** — an agent-safety
  stance, not a transport feature.
- **The session interlock** (`src/session/lock.ts`, `midTurn()`), which is
  about Claude's transcript, not Slack.

## Sources

- installed: `node_modules/@slack/{bolt,web-api,types,socket-mode}` (5.0.0 / 8.0.0 / 3.0.0 / 3.0.0)
- [node-slack-sdk](https://github.com/slackapi/node-slack-sdk) · [releases](https://github.com/slackapi/node-slack-sdk/releases) · [web-api docs](https://docs.slack.dev/tools/node-slack-sdk/web-api/)
- [ChatStreamer reference](https://docs.slack.dev/tools/node-slack-sdk/reference/web-api/classes/ChatStreamer/) · [chat-stream.ts](https://github.com/slackapi/node-slack-sdk/blob/main/packages/web-api/src/chat-stream.ts) · [chat streaming changelog (2025-10-07)](https://docs.slack.dev/changelog/2025/10/7/chat-streaming/) · [chat.startStream](https://docs.slack.dev/reference/methods/chat.startStream/)
- [bolt-js releases](https://github.com/slackapi/bolt-js/releases) · [Bolt v5.0.0](https://github.com/slackapi/bolt-js/releases/tag/v5.0.0) · [AI apps concepts](https://docs.slack.dev/tools/bolt-js/concepts/ai-apps) · [Assistant class](https://docs.slack.dev/tools/bolt-js/concepts/using-the-assistant-class/) · [actions](https://docs.slack.dev/tools/bolt-js/concepts/actions/)
- [bolt-js-assistant-template](https://github.com/slack-samples/bolt-js-assistant-template) (feedback buttons only, no approval gating)
