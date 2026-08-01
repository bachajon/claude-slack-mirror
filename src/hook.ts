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
import { acquire, release, conflict, listLive, surfaceOf } from "./session/lock.js";

interface HookPayload {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
}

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

  const msg =
    `⚠️ CONCURRENCY LOCK: session ${sessionId} is being driven from ` +
    `"${other.surface}" (pid ${other.pid}${other.cwd ? `, cwd ${other.cwd}` : ""}). ` +
    `Two drivers on one session corrupt its transcript. Pause and coordinate, ` +
    `or stop the ${other.surface} session first.`;

  if (process.env.CSM_LOCK_MODE === "warn") {
    // Advisory: inject context for the LLM, don't block.
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: payload.hook_event_name ?? "UserPromptSubmit",
          additionalContext: msg,
        },
      }),
    );
    return;
  }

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
