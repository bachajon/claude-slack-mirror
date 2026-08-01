import type { WebClient } from "@slack/web-api";
import type { AnyBlock } from "@slack/types";
import type { AnyChunk } from "@slack/types";
import { chunkText, truncateDetail, MAX_STREAM_CHARS } from "./limits.js";

/** Minimum gap between Slack calls, mirroring afk-code's 100ms chunk pacing. */
const MIN_SEND_INTERVAL_MS = 120;
const MAX_RETRIES = 3;

/** Approximate character cost of a chunk batch, for rollover accounting. */
function chunkSize(chunks: AnyChunk[]): number {
  let total = 0;
  for (const chunk of chunks) {
    if (chunk.type === "markdown_text") total += chunk.text.length;
    else if (chunk.type === "task_update") {
      total += (chunk.title?.length ?? 0) + (chunk.details?.length ?? 0) + 40;
    } else total += 200; // blocks: rough allowance
  }
  return total;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How long to wait before retrying, or null if the error isn't retryable.
 *
 * Rate limits and transient server errors are worth retrying; a malformed
 * request (`invalid_blocks`, `streaming_mode_mismatch`) will fail identically
 * every time and should surface immediately.
 */
function retryDelayMs(error: unknown, attempt: number): number | null {
  if (attempt >= MAX_RETRIES) return null;
  const e = error as {
    code?: string;
    data?: { error?: string; response_metadata?: { messages?: string[] } };
    retryAfter?: number;
    headers?: Record<string, string>;
  };

  if (e?.code === "slack_webapi_rate_limited" || e?.data?.error === "ratelimited") {
    const retryAfter =
      e.retryAfter ?? Number(e.headers?.["retry-after"] ?? e.headers?.["Retry-After"]);
    return Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : 1000 * 2 ** attempt;
  }

  // Transient transport/server failures.
  if (e?.code === "slack_webapi_request_error" || e?.code === "slack_webapi_platform_error") {
    const slackError = e.data?.error ?? "";
    if (/internal_error|service_unavailable|fatal_error|timeout/.test(slackError)) {
      return 500 * 2 ** attempt;
    }
  }
  return null;
}

/**
 * Thin wrapper over Slack's agent streaming API
 * (`chat.startStream` / `appendStream` / `stopStream`).
 *
 * Every other Claude-to-Slack bridge surveyed (OpenClaw, claude-threads,
 * slack-claude-agent) predates this API and simulates streaming with
 * `chat.postMessage` + throttled `chat.update`. This uses the native path, so
 * tool calls render as real timeline task cards rather than edited text.
 */
export class Timeline {
  #client: WebClient;
  #channel: string;
  #threadTs: string;
  #ts: string | undefined;
  /** Serializes sends: stream chunks must arrive in order. */
  #queue: Promise<unknown> = Promise.resolve();
  #lastSendAt = 0;
  #starting: Promise<void> | undefined;
  /** Chars accumulated in the current stream; drives rollover. */
  #streamedChars = 0;

  constructor(client: WebClient, channel: string, threadTs: string) {
    this.#client = client;
    this.#channel = channel;
    this.#threadTs = threadTs;
  }

  /**
   * Run an API call with pacing and retry.
   *
   * A busy turn emits many appends in quick succession; without pacing that
   * trips Slack's per-channel rate limit, and a 429 mid-stream would otherwise
   * lose a chunk. Honors `Retry-After` when Slack supplies it.
   */
  async #call<T>(fn: () => Promise<T>): Promise<T> {
    const since = Date.now() - this.#lastSendAt;
    if (since < MIN_SEND_INTERVAL_MS) {
      await delay(MIN_SEND_INTERVAL_MS - since);
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const result = await fn();
        this.#lastSendAt = Date.now();
        return result;
      } catch (error) {
        lastError = error;
        const wait = retryDelayMs(error, attempt);
        if (wait === null) throw error;
        await delay(wait);
      }
    }
    throw lastError;
  }

  /** Queue a call so ordering is preserved across concurrent callers. */
  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.catch(() => {}).then(() => this.#call(fn));
    // Swallow on the chain itself so one failure doesn't poison the queue;
    // the returned promise still rejects for the caller.
    this.#queue = next.catch(() => {});
    return next;
  }

  /**
   * Text and task-card appends are cosmetic: `#chunks` already retries hard
   * (reopen a closed stream, degrade markup), so if it still fails the right
   * move is to log and move on — never throw. A thrown streaming error here
   * would either abort the turn (runner) or escape to Bolt as an unhandled
   * `event_callback` rejection (the log spam). `blocks()` is deliberately NOT
   * best-effort: its throw drives the approval-card postMessage fallback.
   */
  #swallow(op: string, error: unknown): void {
    const e = error as { data?: { error?: string }; message?: string };
    console.log(`[timeline] ${op} dropped: ${e?.data?.error ?? e?.message ?? String(error)}`);
  }

  get ts(): string | undefined {
    return this.#ts;
  }

  get isOpen(): boolean {
    return this.#ts !== undefined;
  }

  /** Opens the stream. `task_display_mode: "timeline"` renders per-step cards. */
  async start(initialText = ""): Promise<void> {
    if (this.#ts) return;
    // Dedupe concurrent opens: several callers may hit #ensureOpen at once.
    if (this.#starting) return this.#starting;

    this.#starting = (async () => {
      const res = await this.#call(() =>
        this.#client.chat.startStream({
          channel: this.#channel,
          thread_ts: this.#threadTs,
          task_display_mode: "timeline",
          ...(initialText
            ? {
                chunks: [
                  { type: "markdown_text", text: chunkText(initialText)[0] ?? "" },
                ] as never,
              }
            : {}),
        }),
      );
      this.#ts = res.ts as string | undefined;
      this.#streamedChars = initialText.length;
    })();

    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  /**
   * Append assistant text.
   *
   * Must go through a `markdown_text` *chunk*, not the top-level
   * `markdown_text` parameter: a stream opened with `task_display_mode` is
   * chunk-based, and mixing the two forms makes Slack reject the call with
   * `streaming_mode_mismatch`.
   */
  async text(markdown: string): Promise<void> {
    if (!markdown) return;
    try {
      await this.#ensureOpen();
      // Slack rejects oversized payloads rather than truncating, so long model
      // output has to be split before it goes anywhere near the API.
      for (const piece of chunkText(markdown)) {
        await this.#chunks([{ type: "markdown_text", text: piece }]);
      }
    } catch (error) {
      this.#swallow("text", error);
    }
  }

  /**
   * Emit/advance a task card. Call with the same `id` and a new `status` to
   * move a step from in_progress to complete.
   *
   * NOTE: Slack's status enum is `complete`, not `completed`.
   */
  async task(task: {
    id: string;
    title: string;
    status: "pending" | "in_progress" | "complete" | "error";
    details?: string;
    output?: string;
  }): Promise<void> {
    try {
      await this.#ensureOpen();
      await this.#chunks([
        {
          type: "task_update",
          ...task,
          ...(task.details ? { details: truncateDetail(task.details) } : {}),
          ...(task.output ? { output: truncateDetail(task.output) } : {}),
        },
      ]);
    } catch (error) {
      this.#swallow("task", error);
    }
  }

  /**
   * Append interactive blocks mid-stream.
   *
   * Slack's prose docs say blocks are only accepted by `chat.stopStream`, but
   * the published types include `BlocksChunk` in the `AnyChunk` union that
   * `appendStream` accepts. Which is authoritative is untested against the live
   * API, so this throws on failure and the caller falls back to closing the
   * stream and reopening a new one after the decision (see `runner.ts`).
   */
  async blocks(blocks: AnyBlock[]): Promise<void> {
    await this.#ensureOpen();
    await this.#chunks([{ type: "blocks", blocks } as AnyChunk]);
  }

  /**
   * Closes the stream, optionally with trailing text and/or blocks.
   * Trailing text goes as a chunk (see `text()`); `blocks` is a real
   * top-level parameter on stopStream and is the documented way to attach
   * interactive elements to a stream.
   */
  async stop(final?: { markdown?: string; blocks?: AnyBlock[] }): Promise<void> {
    if (!this.#ts) return;
    const ts = this.#ts;
    // Clear first: if the API call fails, we must not try to close it again
    // (e.g. from an error handler) and mask the original error.
    this.#ts = undefined;

    // Only the last piece can ride along on stopStream; anything longer is
    // appended first so nothing is dropped at the end of a turn.
    const pieces = final?.markdown ? chunkText(final.markdown) : [];
    const tail = pieces.pop();
    try {
      for (const piece of pieces) {
        await this.#enqueue(() =>
          this.#client.chat.appendStream({
            channel: this.#channel,
            ts,
            chunks: [{ type: "markdown_text", text: piece }] as never,
          }),
        );
      }

      await this.#enqueue(() =>
        this.#client.chat.stopStream({
          channel: this.#channel,
          ts,
          ...(tail ? { chunks: [{ type: "markdown_text", text: tail }] as never } : {}),
          ...(final?.blocks ? { blocks: final.blocks as never } : {}),
        }),
      );
    } catch (error) {
      // Finalizing is cosmetic — never throw. If Slack already closed this
      // stream server-side there is nothing left to flush; other failures are
      // logged and dropped rather than aborting the turn or leaking to Bolt.
      const slackError = (error as { data?: { error?: string } })?.data?.error ?? "";
      if (/message_not_in_streaming_state|not_in_streaming|message_not_found/i.test(slackError)) {
        console.log(`[timeline] stop on already-closed stream (${slackError}); ignoring`);
      } else {
        this.#swallow("stop", error);
      }
    }
  }

  /**
   * Roll over to a fresh stream when the current one is near Slack's
   * per-message ceiling.
   *
   * The limit applies to the message's accumulated content, not to individual
   * appends, so a long turn has to be spread across several messages in the
   * thread. Without this, a verbose turn dies mid-answer with `msg_too_long`
   * and the user sees a truncated response with no explanation.
   */
  async #rollIfNeeded(incoming: number): Promise<void> {
    if (!this.#ts) return;
    if (this.#streamedChars + incoming <= MAX_STREAM_CHARS) return;

    await this.stop({ markdown: "_…continued below_" });
    this.#streamedChars = 0;
    await this.start();
  }

  /**
   * Strip markup Slack may reject, so a message degrades instead of vanishing.
   * Model output is not guaranteed to be valid Slack markdown — nested or
   * unbalanced constructs can fail the call, and losing the answer entirely is
   * a far worse outcome than losing its formatting.
   */
  static plainText(text: string): string {
    return text
      .replace(/```[a-zA-Z]*\n?/g, "")
      .replace(/[*_~`]/g, "")
      .replace(/^\s*#+\s*/gm, "")
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 ($2)");
  }

  async #chunks(chunks: AnyChunk[]): Promise<void> {
    const size = chunkSize(chunks);
    await this.#rollIfNeeded(size);
    const ts = this.#ts!;
    this.#streamedChars += size;
    try {
      await this.#enqueue(() =>
        this.#client.chat.appendStream({
          channel: this.#channel,
          ts,
          chunks: chunks as never,
        }),
      );
    } catch (error) {
      const slackError = (error as { data?: { error?: string } })?.data?.error ?? "";

      // Stale stream: Slack closed it server-side (idle timeout, or a concurrent
      // stop on the same thread — e.g. a mirror tail and a live turn sharing one
      // thread). Our #ts is dead, so reopen a fresh stream and replay this batch
      // once. Without this the append throws unhandled and the whole reply
      // vanishes; the turn only appears to "crash".
      if (/message_not_in_streaming_state|not_in_streaming|message_not_found/i.test(slackError)) {
        console.log(`[timeline] ${slackError}; reopening stream`);
        this.#ts = undefined;
        this.#streamedChars = 0;
        await this.start();
        const fresh = this.#ts!;
        this.#streamedChars += size;
        await this.#enqueue(() =>
          this.#client.chat.appendStream({ channel: this.#channel, ts: fresh, chunks: chunks as never }),
        );
        return;
      }

      // Retry once without markup before giving up on the content.
      const isMarkupProblem = /invalid_blocks|invalid_arguments|markdown/i.test(slackError);
      const textChunks = chunks.filter((c) => c.type === "markdown_text");
      if (!isMarkupProblem || textChunks.length === 0) throw error;

      console.log(`[timeline] ${slackError}; retrying as plain text`);
      await this.#enqueue(() =>
        this.#client.chat.appendStream({
          channel: this.#channel,
          ts,
          chunks: textChunks.map((c) => ({
            type: "markdown_text",
            text: Timeline.plainText((c as { text: string }).text),
          })) as never,
        }),
      );
    }
  }

  async #ensureOpen(): Promise<void> {
    if (!this.#ts) await this.start();
  }
}
