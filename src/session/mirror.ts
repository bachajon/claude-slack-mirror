import { existsSync, statSync } from "node:fs";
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

export interface MirrorEntry {
  role: "user" | "assistant";
  text: string;
  tools: string[];
  /** Which surface wrote it — `sdk-ts` is us, anything else is external. */
  entrypoint?: string;
}

export interface MirrorOptions {
  sessionId: string;
  cwd: string;
  onEntry: (entry: MirrorEntry) => Promise<void>;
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

function parseEntry(raw: unknown): MirrorEntry | null {
  const d = raw as {
    entrypoint?: string;
    message?: { role?: string; content?: unknown };
  };
  const role = d.message?.role;
  if (role !== "user" && role !== "assistant") return null;

  const parts: string[] = [];
  const tools: string[] = [];
  const content = d.message?.content;
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content as { type?: string; text?: string; name?: string }[]) {
      if (b.type === "text" && b.text) parts.push(b.text);
      else if (b.type === "tool_use" && b.name) tools.push(b.name);
      // tool_result blocks are skipped: large, machine-facing, and rarely
      // what a human following along needs to see.
    }
  }

  const text = parts.join("\n").trim();
  if (!text && tools.length === 0) return null;
  return { role, text, tools, entrypoint: d.entrypoint };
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
    this.#schedule();
  }
}

/** Format an entry for Slack. */
export function formatEntry(entry: MirrorEntry): string | null {
  if (entry.role === "user") return entry.text ? `*You:* ${entry.text}` : null;
  if (entry.text) return entry.text;
  return entry.tools.length ? `_${[...new Set(entry.tools)].join(", ")}_` : null;
}
