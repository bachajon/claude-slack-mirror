import type { WebClient } from "@slack/web-api";
import type { AnyBlock } from "@slack/types";
import type { AnyChunk } from "@slack/types";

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

  constructor(client: WebClient, channel: string, threadTs: string) {
    this.#client = client;
    this.#channel = channel;
    this.#threadTs = threadTs;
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
    const res = await this.#client.chat.startStream({
      channel: this.#channel,
      thread_ts: this.#threadTs,
      task_display_mode: "timeline",
      ...(initialText ? { markdown_text: initialText } : {}),
    });
    this.#ts = res.ts as string | undefined;
  }

  async text(markdown: string): Promise<void> {
    if (!markdown) return;
    await this.#ensureOpen();
    await this.#client.chat.appendStream({
      channel: this.#channel,
      ts: this.#ts!,
      markdown_text: markdown,
    });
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
    await this.#ensureOpen();
    await this.#chunks([{ type: "task_update", ...task }]);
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

  /** Closes the stream, optionally with trailing text and/or blocks. */
  async stop(final?: { markdown?: string; blocks?: AnyBlock[] }): Promise<void> {
    if (!this.#ts) return;
    await this.#client.chat.stopStream({
      channel: this.#channel,
      ts: this.#ts,
      ...(final?.markdown ? { markdown_text: final.markdown } : {}),
      ...(final?.blocks ? { blocks: final.blocks as never } : {}),
    });
    this.#ts = undefined;
  }

  async #chunks(chunks: AnyChunk[]): Promise<void> {
    await this.#client.chat.appendStream({
      channel: this.#channel,
      ts: this.#ts!,
      chunks: chunks as never,
    });
  }

  async #ensureOpen(): Promise<void> {
    if (!this.#ts) await this.start();
  }
}
