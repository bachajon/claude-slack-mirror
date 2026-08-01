#!/usr/bin/env node
/**
 * Self-check for the session-lock logic. No Slack, no agent, no network.
 *   npx tsx scripts/test-locks.ts
 *
 * Uses a throwaway lock dir and a mix of a live pid (this process) and a dead
 * one to exercise conflict detection and stale reclamation.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "csm-locks-"));
process.env.CSM_LOCK_DIR = dir;

const { acquire, release, conflict, listLive } = await import("../src/session/lock.js");
const { mergeHooks, removeHooks, validate } = await import("../src/session/hookConfig.js");

const S1 = "sess-1111";
const S2 = "sess-2222";
const DEAD_PID = 999_999; // not a real process

try {
  // A live Slack claim on S1.
  acquire(S1, { surface: "slack", pid: process.pid, cwd: "/tmp/proj" });

  // Desktop looking at S1 sees the live Slack claim; Slack looking at S1 does not
  // (same surface never conflicts with itself).
  assert.ok(conflict(S1, "desktop"), "desktop should see the live slack claim");
  assert.equal(conflict(S1, "slack"), null, "slack must not conflict with its own claim");

  // A claim held by a dead pid is stale → no conflict.
  acquire(S2, { surface: "desktop", pid: DEAD_PID, cwd: "/tmp/other" });
  assert.equal(conflict(S2, "slack"), null, "a dead-pid claim must read as stale");

  // Only the live claim shows up in listLive().
  const live = listLive();
  assert.equal(live.length, 1, `exactly one live claim, got ${live.length}`);
  assert.equal(live[0]!.sessionId, S1);

  // Releasing clears the conflict.
  release(S1, { surface: "slack", pid: process.pid });
  assert.equal(conflict(S1, "desktop"), null, "release should clear the claim");

  // --- takeover is now a no-op: driving is end_turn-gated, so the old SIGTERM
  //     eviction was removed. It must neither kill the other surface's process
  //     nor drop its claim. (Guards against re-introducing the eviction.)
  const { spawn } = await import("node:child_process");
  const { handleCommand } = await import("../src/slack/commands.js");
  const S3 = "sess-3333";
  const victim = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    acquire(S3, { surface: "desktop", pid: victim.pid!, cwd: "/tmp/desktop" });
    assert.ok(conflict(S3, "slack"), "precondition: slack sees the live desktop claim");

    const res = await handleCommand("takeover", {
      cwd: "/tmp",
      overrides: {},
      stopMirror: () => false,
      currentSessionId: async () => S3,
    });
    assert.ok(res?.text, `takeover should return an informational reply, got ${JSON.stringify(res)}`);
    assert.ok(!/took over/i.test(res!.text!), "takeover must not claim to have evicted anything");

    await new Promise((r) => setTimeout(r, 200)); // give any (unwanted) SIGTERM time to land
    let victimAlive = true;
    try {
      process.kill(victim.pid!, 0);
    } catch {
      victimAlive = false;
    }
    assert.equal(victimAlive, true, "takeover must NOT kill the other surface's process");
    assert.ok(conflict(S3, "slack"), "takeover must NOT evict the desktop claim");
  } finally {
    try {
      victim.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }

  // --- hook-config install/validate logic (pure) ---
  const HP = "/repo/dist/hook.js";
  const existing = { apiKeyHelper: "keep-me", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "other-tool" }] }] } };

  const installed = mergeHooks(existing as never, HP, "warn") as { apiKeyHelper: string; hooks: Record<string, unknown[]> };
  assert.equal(installed.apiKeyHelper, "keep-me", "merge must preserve unrelated top-level keys");
  assert.equal(installed.hooks.PreToolUse.length, 2, "merge must keep the foreign PreToolUse entry and add ours");
  assert.ok(validate(installed as never, HP).every((c) => c.ok), "a fresh install must validate clean");
  assert.ok(
    JSON.stringify(installed).includes("CSM_LOCK_MODE=warn"),
    "warn mode must be baked into the check command",
  );

  // Idempotent: installing again does not duplicate our entries.
  const twice = mergeHooks(installed as never, HP, "block") as { hooks: Record<string, unknown[]> };
  assert.equal(twice.hooks.SessionStart.length, 1, "re-install must not duplicate our entries");
  assert.ok(!JSON.stringify(twice).includes("CSM_LOCK_MODE=warn"), "re-install in block mode must drop the warn prefix");

  // Uninstall removes only ours; the foreign Bash hook survives.
  const removed = removeHooks(twice as never) as { hooks?: Record<string, unknown[]> };
  assert.equal(removed.hooks?.PreToolUse.length, 1, "uninstall must keep the foreign entry");
  assert.equal(removed.hooks?.SessionStart, undefined, "uninstall must drop an event that was only ours");
  assert.ok(!validate(removed as never, HP).every((c) => c.ok), "after uninstall, validate must report missing");

  console.log("ok — session-lock self-check passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
