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

  console.log("ok — session-lock self-check passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
