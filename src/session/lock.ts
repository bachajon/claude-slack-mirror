import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Advisory, single-machine interlock so two drivers never append to one
 * session transcript at the same time (Slack bot vs. the desktop/terminal on
 * the same `--resume <id>`). See docs/session-locks.md for the full rationale.
 *
 * Each active driver writes one claim file per (session, surface). "Is it still
 * held?" is answered by PID liveness first — the transcript clobber is a
 * concurrent-*write* race, and a live process is what makes a write imminent.
 * A generous TTL is only a backstop for the PID-reuse / zombie edge; it is
 * deliberately NOT the primary lease, because hooks are event-driven (no
 * heartbeat between events) and a short TTL would falsely expire an idle-but-
 * open session and invite the very clobber this prevents.
 */
export interface LockRecord {
  sessionId: string;
  /** "slack" | "desktop" | any custom surface tag (from CSM_SURFACE). */
  surface: string;
  /** The session process. In a hook that's the parent (`sessionPid()`); in the
   *  bot it's the daemon's own pid, released explicitly at turn end. */
  pid: number;
  /** Process start time, to defeat PID reuse after a crash. */
  startedAt: string;
  cwd?: string;
  acquiredAt: string;
  /** Refreshed on each hook event; feeds the backstop TTL only. */
  lastActivity: string;
}

/** Backstop only — PID liveness is the primary signal. Generous on purpose. */
export const STALE_TTL_MS = 45 * 60 * 1000;

function expandHome(p: string): string {
  if (p === "~") return homedir();
  return p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

/**
 * Same default as Config.stateDir, recomputed from the environment so the
 * standalone hook and the bot agree without sharing the Config object.
 * Override with CSM_LOCK_DIR.
 */
export function lockDir(): string {
  if (process.env.CSM_LOCK_DIR) return expandHome(process.env.CSM_LOCK_DIR);
  const stateDir = expandHome(process.env.CSM_STATE_DIR ?? "~/.claude-slack-mirror");
  return join(stateDir, "session-locks");
}

/**
 * Which surface this process is. The bot injects CSM_SURFACE=slack into the
 * spawned agent's env (see runner.ts); a desktop/terminal session has no such
 * variable and defaults to "desktop".
 */
export function surfaceOf(): string {
  return (process.env.CSM_SURFACE || "").trim() || "desktop";
}

/**
 * The claude session process is the hook's PARENT — the short-lived hook's own
 * pid is dead by the time another surface checks it.
 */
export function sessionPid(): number {
  return process.ppid;
}

function safe(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, "_");
}

function lockPath(sessionId: string, surface: string): string {
  return join(lockDir(), `${safe(sessionId)}__${safe(surface)}.json`);
}

function procStartTime(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"], // discard ps's stderr (e.g. bad pid)
    }).trim();
  } catch {
    return "";
  }
}

function isAlive(pid: number): boolean {
  if (!pid || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = the process exists but isn't ours; still "alive".
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function read(path: string): LockRecord | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LockRecord;
  } catch {
    return null;
  }
}

/** A record iff its process is still the SAME live process and within the
 *  backstop window; null when stale (i.e. reclaimable). */
export function liveOrNull(rec: LockRecord): LockRecord | null {
  if (!isAlive(rec.pid)) return null;
  if (rec.startedAt) {
    const now = procStartTime(rec.pid);
    if (now && now !== rec.startedAt) return null; // pid was recycled
  }
  if (Date.now() - Date.parse(rec.lastActivity) > STALE_TTL_MS) return null;
  return rec;
}

/** Record or refresh this surface's claim on the session. Atomic via rename. */
export function acquire(
  sessionId: string,
  opts: { surface?: string; pid?: number; cwd?: string } = {},
): LockRecord {
  const surface = opts.surface ?? surfaceOf();
  const pid = opts.pid ?? sessionPid();
  mkdirSync(lockDir(), { recursive: true });
  const path = lockPath(sessionId, surface);
  const prev = read(path);
  const now = new Date().toISOString();
  const rec: LockRecord = {
    sessionId,
    surface,
    pid,
    startedAt: procStartTime(pid),
    cwd: opts.cwd ?? prev?.cwd,
    acquiredAt: prev?.pid === pid && prev.acquiredAt ? prev.acquiredAt : now,
    lastActivity: now,
  };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
  renameSync(tmp, path);
  return rec;
}

/** Drop this surface's claim (only if we own it, or it's already dead). */
export function release(sessionId: string, opts: { surface?: string; pid?: number } = {}): void {
  const surface = opts.surface ?? surfaceOf();
  const pid = opts.pid ?? sessionPid();
  const path = lockPath(sessionId, surface);
  const rec = read(path);
  if (!rec) return;
  if (rec.pid === pid || !isAlive(rec.pid)) {
    try {
      rmSync(path);
    } catch {
      /* already gone */
    }
  }
}

/** A live claim on this session held by a DIFFERENT surface, or null. */
export function conflict(sessionId: string, mySurface = surfaceOf()): LockRecord | null {
  let names: string[];
  try {
    names = readdirSync(lockDir());
  } catch {
    return null;
  }
  const prefix = `${safe(sessionId)}__`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const rec = read(join(lockDir(), name));
    if (!rec || rec.surface === mySurface) continue;
    if (liveOrNull(rec)) return rec;
  }
  return null;
}

/** All live claims across sessions/surfaces — for status / list. */
export function listLive(): LockRecord[] {
  let names: string[];
  try {
    names = readdirSync(lockDir());
  } catch {
    return [];
  }
  const out: LockRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const rec = read(join(lockDir(), name));
    if (rec && liveOrNull(rec)) out.push(rec);
  }
  return out;
}

/**
 * Interrupt the current holder (SIGINT = like pressing Esc, aborts the turn)
 * and drop its claim. Returns the holder that was signalled, or null.
 *
 * Note: SIGINT aborts the holder's active turn; it does not close a
 * persistently-open desktop tab, which will re-register on its next event. Use
 * it to stop a running agent, not to permanently evict an idle tab.
 */
export function takeOver(sessionId: string, mySurface = surfaceOf()): LockRecord | null {
  const other = conflict(sessionId, mySurface);
  if (!other) return null;
  try {
    process.kill(other.pid, "SIGINT");
  } catch {
    /* already gone */
  }
  try {
    rmSync(lockPath(sessionId, other.surface));
  } catch {
    /* already gone */
  }
  return other;
}
