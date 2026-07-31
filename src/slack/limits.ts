/**
 * Slack size limits and the chunking needed to stay under them.
 *
 * Slack rejects oversized payloads outright rather than truncating, so a long
 * answer or a large tool result fails the whole call. Everything outbound goes
 * through here first.
 */

/**
 * Max characters per outgoing text chunk.
 *
 * Deliberately below Slack's documented 4,000-character block text ceiling:
 * the limit is counted after Slack expands entities (`<@U123>` renders shorter
 * than it counts), so a value at the boundary fails intermittently on exactly
 * the messages that are hardest to reproduce.
 */
export const MAX_TEXT_CHUNK = 3500;

/**
 * Max characters accumulated in a single streamed message before rolling over
 * to a new one.
 *
 * Measured, not documented (see `scripts/probe-limits.ts`): a single 3,500-char
 * append succeeds, but a stream fails with `msg_too_long` once its *cumulative*
 * content passes roughly 12,000 characters. The ceiling is therefore on the
 * message, not the append — chunking alone doesn't avoid it, so `Timeline`
 * closes the stream and opens a fresh one as this threshold approaches.
 * Held well below the observed failure point since task cards and Slack's own
 * formatting also count against it.
 */
export const MAX_STREAM_CHARS = 9000;

/** Max characters in a task card's `details` line. */
export const MAX_TASK_DETAIL = 500;

/** Max blocks Slack accepts in one message. */
export const MAX_BLOCKS = 50;

const FENCE = "```";

/** Count of unclosed code fences in a string. */
function fenceIsOpen(text: string): boolean {
  let count = 0;
  let index = text.indexOf(FENCE);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(FENCE, index + FENCE.length);
  }
  return count % 2 === 1;
}

/**
 * Split text into Slack-sized pieces, preferring to break at paragraph, then
 * line, then word boundaries.
 *
 * Code fences are tracked across the split: if a piece ends inside a fenced
 * block, it is closed and the next piece reopens it. Without this, a long code
 * block renders as one broken fence followed by raw text.
 */
export function chunkText(text: string, max = MAX_TEXT_CHUNK): string[] {
  if (text.length <= max) return text ? [text] : [];

  const chunks: string[] = [];
  let remaining = text;
  // Reserve room for the fence markers we may have to add.
  const budget = max - FENCE.length * 2 - 2;

  while (remaining.length > max) {
    let cut = findBreak(remaining, budget);
    let piece = remaining.slice(0, cut);
    remaining = remaining.slice(cut);

    if (fenceIsOpen(piece)) {
      piece = `${piece}\n${FENCE}`;
      remaining = `${FENCE}\n${remaining.replace(/^\n+/, "")}`;
    }
    chunks.push(piece);
  }

  if (remaining.trim()) chunks.push(remaining);
  return chunks;
}

/** Prefer a paragraph break, then a newline, then a space; else hard-cut. */
function findBreak(text: string, budget: number): number {
  const window = text.slice(0, budget);
  for (const separator of ["\n\n", "\n", " "]) {
    const index = window.lastIndexOf(separator);
    // Ignore breaks so early that we'd emit a tiny chunk and loop forever.
    if (index > budget * 0.5) return index + separator.length;
  }
  return budget;
}

/** Single-line, length-capped text for a task card detail. */
export function truncateDetail(text: string, max = MAX_TASK_DETAIL): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}
