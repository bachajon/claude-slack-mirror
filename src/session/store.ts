import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Persistent map from a Slack thread to a Claude session id.
 *
 * The session id is the whole point of integration: it's the same id the
 * Claude Code CLI uses, so `claude --resume <id>` in a terminal picks up
 * exactly what happened in Slack, and vice versa. We store only the mapping;
 * the conversation itself lives in Claude's own transcript at
 * `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.
 */
/** What a Slack thread is bound to. */
export interface ThreadBinding {
  sessionId: string;
  /**
   * Working directory the session lives under. Stored because sessions are
   * keyed by encoded cwd: a thread that adopted a session from another
   * project has to run its turns in *that* directory, or `resume` looks in
   * the wrong place and silently starts a fresh session.
   */
  cwd: string;
  /**
   * Slack ts of the last message this thread actually processed. Used on
   * startup to detect messages that arrived while the service was down —
   * Slack does not document any delivery guarantee for a disconnected Socket
   * Mode app, so we reconcile against conversation history rather than
   * assume events were queued.
   */
  lastSeenTs?: string;
  /**
   * Whether this thread mirrors its session's transcript. Persisted so a
   * restart resumes mirroring — a mirror that silently stops when the process
   * bounces is worse than none, because the thread looks live but isn't.
   */
  mirrored?: boolean;
}

export class SessionStore {
  #path: string;
  #map = new Map<string, ThreadBinding>();
  #loaded = false;

  constructor(stateDir: string) {
    this.#path = join(stateDir, "threads.json");
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    try {
      const raw = await readFile(this.#path, "utf8");
      const parsed = JSON.parse(raw) as Record<string, string | ThreadBinding>;
      // Older files stored a bare session id string; treat those as bindings
      // with an unknown cwd so existing threads keep working.
      this.#map = new Map(
        Object.entries(parsed).map(([key, value]) => [
          key,
          typeof value === "string" ? { sessionId: value, cwd: "" } : value,
        ]),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
    this.#loaded = true;
  }

  async #persist(): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    // Write-then-rename so a crash mid-write can't truncate the mapping.
    const tmp = `${this.#path}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(this.#map), null, 2));
    await rename(tmp, this.#path);
  }

  /** Slack thread_ts is unique per channel, so key on both. */
  static key(channel: string, threadTs: string): string {
    return `${channel}:${threadTs}`;
  }

  async get(channel: string, threadTs: string): Promise<ThreadBinding | undefined> {
    await this.#load();
    return this.#map.get(SessionStore.key(channel, threadTs));
  }

  async set(
    channel: string,
    threadTs: string,
    sessionId: string,
    cwd: string,
  ): Promise<void> {
    await this.#load();
    const key = SessionStore.key(channel, threadTs);
    const previous = this.#map.get(key);
    this.#map.set(key, { ...previous, sessionId, cwd });
    await this.#persist();
  }

  /** Turn transcript mirroring on or off for a thread. */
  async setMirrored(channel: string, threadTs: string, mirrored: boolean): Promise<void> {
    await this.#load();
    const key = SessionStore.key(channel, threadTs);
    const previous = this.#map.get(key);
    if (!previous) return;
    this.#map.set(key, { ...previous, mirrored });
    await this.#persist();
  }

  /**
   * Record the last handled message, for offline catch-up on restart.
   *
   * Monotonic: the marker only ever moves forward. Slack's
   * `conversations.replies` always returns the thread parent regardless of the
   * `oldest` filter, so a naive "take the newest survivor" can hand back the
   * root message and drag the marker backwards — after which every restart
   * re-reports the same gap forever.
   *
   * Upserts, because a thread's first message is handled before any session
   * exists to bind to; without this, the opening message of every thread would
   * be left unmarked and reported as missed on the next restart.
   */
  async markSeen(channel: string, threadTs: string, ts: string): Promise<void> {
    await this.#load();
    const key = SessionStore.key(channel, threadTs);
    const previous = this.#map.get(key);
    if (previous?.lastSeenTs && Number(ts) <= Number(previous.lastSeenTs)) return;
    // Spread `previous` first: building a fresh object here silently dropped
    // every other field on the binding (notably `mirrored`), and because this
    // runs on every message the loss was immediate and easy to miss.
    this.#map.set(key, {
      ...previous,
      sessionId: previous?.sessionId ?? "",
      cwd: previous?.cwd ?? "",
      lastSeenTs: ts,
    });
    await this.#persist();
  }

  /**
   * The thread currently attached (bound + mirrored) to a session, if any.
   * The safeguard against a session being mirrored into two threads at once:
   * attach checks this before creating a new thread.
   */
  async findBySession(
    sessionId: string,
  ): Promise<{ channel: string; threadTs: string; binding: ThreadBinding } | undefined> {
    await this.#load();
    for (const [key, binding] of this.#map) {
      if (binding.sessionId !== sessionId || !binding.mirrored) continue;
      const index = key.indexOf(":");
      return { channel: key.slice(0, index), threadTs: key.slice(index + 1), binding };
    }
    return undefined;
  }

  /** Forget a thread's binding entirely, used when relocating an attach. */
  async remove(channel: string, threadTs: string): Promise<void> {
    await this.#load();
    if (this.#map.delete(SessionStore.key(channel, threadTs))) await this.#persist();
  }

  /** Every known thread, for startup reconciliation. */
  async all(): Promise<{ channel: string; threadTs: string; binding: ThreadBinding }[]> {
    await this.#load();
    return [...this.#map.entries()].map(([key, binding]) => {
      const index = key.indexOf(":");
      return { channel: key.slice(0, index), threadTs: key.slice(index + 1), binding };
    });
  }
}
