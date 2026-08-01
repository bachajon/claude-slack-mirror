#!/usr/bin/env node
/**
 * Claude Code hook: cross-surface session interlock.
 *
 * Wired into ~/.claude/settings.json (SessionStart / SessionEnd /
 * UserPromptSubmit / PreToolUse) so it runs inside BOTH the desktop's session
 * and the bot's SDK sessions — both load user settings. It records/refreshes
 * this session's claim and blocks a turn when the *other* surface is live on
 * the same session id. See docs/session-locks.md.
 *
 * Fails OPEN on any error: a guard bug must never wedge a session.
 *
 * Subcommands: start (SessionStart) | stop (SessionEnd) |
 *              check (UserPromptSubmit/PreToolUse) | list
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { acquire, release, conflict, listLive, surfaceOf, lockDir } from "./session/lock.js";
import {
  mergeHooks,
  removeHooks,
  validate,
  type LockMode,
  type Settings,
} from "./session/hookConfig.js";

interface HookPayload {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
}

/** Absolute path to this running hook binary (dist/hook.js). */
function selfPath(): string {
  return fileURLToPath(import.meta.url);
}

/** Claude Code settings file: $CLAUDE_CONFIG_DIR/settings.json or ~/.claude/settings.json. */
function settingsPath(): string {
  const base = process.env.CLAUDE_CONFIG_DIR
    ? resolve(process.env.CLAUDE_CONFIG_DIR)
    : join(homedir(), ".claude");
  return join(base, "settings.json");
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Settings;
}

function writeSettingsWithBackup(path: string, settings: Settings): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${path}.bak-${stamp}`;
  if (existsSync(path)) writeFileSync(backup, readFileSync(path));
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
  return existsSync(backup) ? backup : "";
}

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Structural checks (from hookConfig) plus live fs/exec checks. Exit 1 on any failure. */
function doctor(): void {
  const path = settingsPath();
  const hookPath = selfPath();
  const results = [...validate(readSettingsSafe(path), hookPath)];

  results.push({
    name: "hook binary",
    ok: existsSync(hookPath) && statSync(hookPath).isFile(),
    detail: hookPath,
  });

  let runs = false;
  try {
    execFileSync("node", [hookPath, "list"], { stdio: ["ignore", "ignore", "ignore"] });
    runs = true;
  } catch {
    runs = false;
  }
  results.push({ name: "hook runs", ok: runs, detail: `node ${hookPath} list` });

  let writable = false;
  try {
    const d = lockDir();
    execFileSync("mkdir", ["-p", d]);
    writable = existsSync(d);
  } catch {
    writable = false;
  }
  results.push({ name: "lock dir", ok: writable, detail: lockDir() });

  let anyFail = false;
  for (const c of results) {
    if (!c.ok) anyFail = true;
    console.log(`${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
  }
  console.log(anyFail ? "\nFAIL — session-lock hook not fully installed." : "\nOK — session-lock hook installed and healthy.");
  process.exit(anyFail ? 1 : 0);
}

function readSettingsSafe(path: string): Settings {
  try {
    return readSettings(path);
  } catch (e) {
    console.error(`Cannot read ${path}: ${(e as Error).message}`);
    process.exit(1);
  }
}

function install(): void {
  const path = settingsPath();
  const hookPath = selfPath();
  const modeArg = (flagValue("--mode") ?? "block") as LockMode;
  if (modeArg !== "block" && modeArg !== "warn") {
    console.error(`--mode must be "block" or "warn", got "${modeArg}"`);
    process.exit(1);
  }
  const merged = mergeHooks(readSettingsSafe(path), hookPath, modeArg);
  const backup = writeSettingsWithBackup(path, merged);
  console.log(`Installed session-lock hooks (${modeArg} mode) into ${path}`);
  if (backup) console.log(`Backup: ${backup}`);
  console.log("");
  doctor();
}

function uninstall(): void {
  const path = settingsPath();
  const stripped = removeHooks(readSettingsSafe(path));
  const backup = writeSettingsWithBackup(path, stripped);
  console.log(`Removed session-lock hooks from ${path}`);
  if (backup) console.log(`Backup: ${backup}`);
  process.exit(0);
}

void dirname; // reserved for future relative-path resolution

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? "check";

  if (cmd === "list") {
    for (const r of listLive()) {
      console.log(`${r.surface}\t${r.sessionId}\tpid ${r.pid}\t${r.cwd ?? ""}`);
    }
    return;
  }

  // Setup/validation subcommands (no stdin payload).
  if (cmd === "install") return install();
  if (cmd === "uninstall") return uninstall();
  if (cmd === "doctor") return doctor();

  let payload: HookPayload = {};
  try {
    payload = JSON.parse(await readStdin()) as HookPayload;
  } catch {
    /* no/invalid payload → allow */
  }
  const sessionId = payload.session_id;
  if (!sessionId) return; // nothing to key on → allow

  const surface = surfaceOf();
  if (cmd === "start") {
    acquire(sessionId, { cwd: payload.cwd });
    return;
  }
  if (cmd === "stop") {
    release(sessionId);
    return;
  }

  // "check" — UserPromptSubmit / PreToolUse
  const other = conflict(sessionId, surface);
  if (!other) {
    acquire(sessionId, { cwd: payload.cwd }); // refresh our own claim, allow
    return;
  }

  if (process.env.CSM_LOCK_MODE === "warn") {
    // Advisory heads-up for the reverse race: the human here (usually desktop)
    // is about to act while the other surface (usually the Slack bot) is
    // mid-turn on this session. Desktop wins, so never block — just warn.
    // systemMessage surfaces to the human; additionalContext tells the model,
    // so it can pause and ask rather than silently clobbering the in-flight turn.
    const warn =
      `⚠️ the ${other.surface} session is running on this session right now ` +
      `(pid ${other.pid}${other.cwd ? `, cwd ${other.cwd}` : ""}). ` +
      `Acting now may clobber its in-flight turn.`;
    process.stdout.write(
      JSON.stringify({
        systemMessage: warn,
        hookSpecificOutput: {
          hookEventName: payload.hook_event_name ?? "UserPromptSubmit",
          additionalContext: warn,
        },
      }),
    );
    return;
  }

  const msg =
    `⚠️ CONCURRENCY LOCK: session ${sessionId} is being driven from ` +
    `"${other.surface}" (pid ${other.pid}${other.cwd ? `, cwd ${other.cwd}` : ""}). ` +
    `Two drivers on one session corrupt its transcript. Pause and coordinate, ` +
    `or stop the ${other.surface} session first.`;

  // Block: exit 2 with the reason on stderr (Claude Code's generic blocking
  // convention — blocks the prompt on UserPromptSubmit, the tool on PreToolUse).
  process.stderr.write(msg + "\n");
  process.exit(2);
}

main().catch((e) => {
  // Fail OPEN — never wedge a session on a guard bug.
  process.stderr.write(`[session-guard] ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(0);
});
