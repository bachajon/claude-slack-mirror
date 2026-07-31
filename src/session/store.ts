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
export class SessionStore {
  #path: string;
  #map = new Map<string, string>();
  #loaded = false;

  constructor(stateDir: string) {
    this.#path = join(stateDir, "threads.json");
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    try {
      const raw = await readFile(this.#path, "utf8");
      const parsed = JSON.parse(raw) as Record<string, string>;
      this.#map = new Map(Object.entries(parsed));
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

  async get(channel: string, threadTs: string): Promise<string | undefined> {
    await this.#load();
    return this.#map.get(SessionStore.key(channel, threadTs));
  }

  async set(channel: string, threadTs: string, sessionId: string): Promise<void> {
    await this.#load();
    this.#map.set(SessionStore.key(channel, threadTs), sessionId);
    await this.#persist();
  }
}
