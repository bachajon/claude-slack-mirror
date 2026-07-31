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
    this.#map.set(SessionStore.key(channel, threadTs), { sessionId, cwd });
    await this.#persist();
  }
}
