import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";

/**
 * Tails a session transcript and reports new turns.
 *
 * This is the read side of the bridge, and it is deliberately incapable of
 * anything else: it opens a file and reports what appears in it. It never
 * spawns the agent and needs no model credentials, so mirroring a session is
 * a strictly weaker capability than driving one.
 */

export interface MirrorToolUse {
  id: string;
  name: string;
  input: unknown;
}

export interface MirrorToolResult {
  toolUseId: string;
  isError: boolean;
}

/** An inline image block found in the transcript (user-sent or vision result). */
export interface MirrorImage {
  /** MIME type, e.g. "image/png" or "image/jpeg". */
  mediaType: string;
  /** Raw base64-encoded image bytes. */
  data: string;
}

export interface MirrorEntry {
  role: "user" | "assistant";
  text: string;
  /** Tool calls started in this entry, with ids so cards can be advanced. */
  toolUses: MirrorToolUse[];
  /** Results arriving in this entry, used to complete the matching cards. */
  toolResults: MirrorToolResult[];
  /** Inline images attached to this entry (base64, typically from user messages). */
  images: MirrorImage[];
  /** Which surface wrote it — `sdk-ts` is us, anything else is external. */
  entrypoint?: string;
}

export interface MirrorOptions {
  sessionId: string;
  cwd: string;
  onEntry: (entry: MirrorEntry) => Promise<void>;
  /**
   * Fires every poll tick, even when the transcript hasn't grown. Lets the
   * caller show a live "still working" indicator during the silent inference
   * gaps a file-tailer would otherwise render as nothing.
   */
  onTick?: () => Promise<void> | void;
  pollMs?: number;
  /**
   * Skip turns this service itself drove. Those are already streamed live into
   * the thread, so relaying them from the transcript would double-post
   * everything the agent says.
   */
  skipOwnTurns?: boolean;
}

export function transcriptPath(cwd: string, sessionId: string): string {
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return resolve(homedir(), ".claude/projects", encoded, `${sessionId}.jsonl`);
}

const TAIL_BYTES = 64 * 1024;

/**
 * Is a turn currently in flight on this session's transcript?
 *
 * One session = one linear JSONL, so this is the single source of truth for
 * "is anyone iterating right now", independent of which surface is writing.
 * A turn is finished when the last assistant message carries stop_reason
 * "end_turn"; a tool_use (or an assistant message still streaming with no
 * stop_reason) means a turn is still running. Keyed on the last *assistant*
 * message so a freshly appended user prompt (ours, about to start) doesn't
 * read as mid-turn.
 *
 * Fails OPEN (returns false = "idle, allow") — never wedge a turn on a read
 * error, matching the session-lock module's philosophy.
 *
 * ponytail: reads only a 64KB tail, not the whole (multi-MB) transcript; a
 * single assistant message larger than that reads as idle. Widen TAIL_BYTES
 * if that ever bites.
 */
export function midTurn(cwd: string, sessionId: string): boolean {
  let fd: number;
  try {
    fd = openSync(transcriptPath(cwd, sessionId), "r");
  } catch {
    return false; // no transcript yet → nothing running
  }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(TAIL_BYTES, size);
    const buf = Buffer.allocUnsafe(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i].trim();
      if (!ln) continue;
      let o: { type?: string; message?: { stop_reason?: string | null } };
      try {
        o = JSON.parse(ln);
      } catch {
        continue; // e.g. the window sliced through the first line
      }
      if (o.type !== "assistant") continue;
      const stop = o.message?.stop_reason;
      return stop == null ? true : stop !== "end_turn"; // no stop_reason = still streaming
    }
    return false; // no assistant message in the tail → treat as idle
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function parseEntry(raw: unknown): MirrorEntry | null {
  const d = raw as {
    entrypoint?: string;
    message?: { role?: string; content?: unknown };
  };
  const role = d.message?.role;
  if (role !== "user" && role !== "assistant") return null;

  const parts: string[] = [];
  const toolUses: MirrorToolUse[] = [];
  const toolResults: MirrorToolResult[] = [];
  const images: MirrorImage[] = [];
  const content = d.message?.content;
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content as {
      type?: string;
      text?: string;
      name?: string;
      id?: string;
      input?: unknown;
      tool_use_id?: string;
      is_error?: boolean;
      source?: { type?: string; media_type?: string; data?: string };
    }[]) {
      if (b.type === "text" && b.text) parts.push(b.text);
      else if (b.type === "tool_use" && b.name && b.id) {
        toolUses.push({ id: b.id, name: b.name, input: b.input });
      } else if (b.type === "tool_result" && b.tool_use_id) {
        // The result's own content is skipped — large and machine-facing —
        // but its arrival is what advances the card to complete.
        toolResults.push({ toolUseId: b.tool_use_id, isError: Boolean(b.is_error) });
      } else if (b.type === "image" && b.source?.type === "base64" && b.source.media_type && b.source.data) {
        images.push({ mediaType: b.source.media_type, data: b.source.data });
      }
    }
  }

  const text = parts.join("\n").trim();
  if (!text && toolUses.length === 0 && toolResults.length === 0 && images.length === 0) return null;
  return { role, text, toolUses, toolResults, images, entrypoint: d.entrypoint };
}

export class SessionMirror {
  #options: MirrorOptions;
  #offset = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(options: MirrorOptions) {
    this.#options = options;
  }

  get path(): string {
    return transcriptPath(this.#options.cwd, this.#options.sessionId);
  }

  /** Begins tailing from the current end — the point is what happens next. */
  start(): void {
    if (!existsSync(this.path)) {
      throw new Error(`No transcript at ${this.path}`);
    }
    this.#offset = statSync(this.path).size;
    this.#schedule();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.#poll(), this.#options.pollMs ?? 2000);
    this.#timer.unref?.();
  }

  async #poll(): Promise<void> {
    if (this.#stopped) return;
    try {
      const size = statSync(this.path).size;
      if (size < this.#offset) {
        // Truncated or rotated: resync rather than replaying from the start.
        this.#offset = size;
      } else if (size > this.#offset) {
        const buffer = await readFile(this.path);
        const fresh = buffer.subarray(this.#offset).toString("utf8");
        this.#offset = size;

        for (const line of fresh.split("\n")) {
          if (!line.trim()) continue;
          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            // A partially-flushed final line; it arrives complete next poll.
            // Rewind so it isn't skipped.
            this.#offset -= Buffer.byteLength(line, "utf8");
            break;
          }
          const entry = parseEntry(raw);
          if (!entry) continue;
          if (this.#options.skipOwnTurns && entry.entrypoint === "sdk-ts") continue;
          await this.#options.onEntry(entry);
        }
      }
    } catch {
      // A transient read error shouldn't kill the mirror; try again next tick.
    }
    // Runs regardless of file growth — drives the "still working" indicator
    // during gaps where the transcript isn't being appended to.
    try {
      await this.#options.onTick?.();
    } catch {
      /* an indicator hiccup must not kill the tail */
    }
    this.#schedule();
  }
}

/**
 * Plain-text rendering, for the standalone script which posts discrete
 * messages rather than driving a stream.
 */
export function formatEntry(entry: MirrorEntry): string | null {
  if (entry.role === "user") return entry.text ? `*You:* ${entry.text}` : null;
  if (entry.text) return entry.text;
  const names = [...new Set(entry.toolUses.map((t) => t.name))];
  return names.length ? `_${names.join(", ")}_` : null;
}
