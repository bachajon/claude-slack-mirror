#!/usr/bin/env node
/**
 * Agent + approval-gate + session smoke test.
 *
 * Runs real Claude turns with the Slack layer stubbed out and approvals
 * auto-granted, so the whole logic path can be exercised without a human
 * tapping buttons: agent spawn, tool gating, session capture, and — the
 * project's central claim — that resuming by id continues the same
 * on-disk transcript the CLI would open.
 *
 * Usage:
 *   npx tsx scripts/smoke-agent.ts
 */
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { ApprovalRegistry } from "../src/approval/registry.js";
import { runTurn } from "../src/session/runner.js";
import { readEnvFileKeys } from "../src/config.js";
import type { Timeline } from "../src/slack/timeline.js";

const envPath = resolve(process.cwd(), ".env");
const operatorEnvKeys = readEnvFileKeys(envPath);
if (existsSync(envPath)) loadEnvFile(envPath);

const cwd = process.env.CSM_CWD ?? process.cwd();

/** Records what would have been rendered, instead of calling Slack. */
class StubTimeline {
  readonly texts: string[] = [];
  readonly tasks: { id: string; title: string; status: string; details?: string }[] = [];
  isOpen = false;
  async start(): Promise<void> {
    this.isOpen = true;
  }
  async text(markdown: string): Promise<void> {
    this.texts.push(markdown);
  }
  async task(t: { id: string; title: string; status: string; details?: string }): Promise<void> {
    this.tasks.push(t);
  }
  async blocks(): Promise<void> {}
  async stop(): Promise<void> {
    this.isOpen = false;
  }
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    console.error(`  ✗ ${message}`);
    process.exitCode = 1;
  } else {
    console.log(`  ✓ ${message}`);
  }
}

async function main(): Promise<void> {
  console.log(`Agent smoke test (cwd: ${cwd})\n`);

  const approvals = new ApprovalRegistry(60_000);
  const gated: string[] = [];

  // Stands in for the Slack post; rendering is covered by smoke-slack.ts.
  const postApproval = async (): Promise<void> => {};

  // Auto-approve by wrapping request(): each new approval resolves itself,
  // standing in for a human tapping "Allow once".
  const originalRequest = approvals.request.bind(approvals);
  approvals.request = (input) => {
    const result = originalRequest(input);
    gated.push(input.toolName);
    queueMicrotask(() => approvals.resolve(result.request.id, "allow-once"));
    return result;
  };

  const timeline = new StubTimeline();

  // Use a command with a side effect. Claude Code auto-approves commands it
  // classifies as trivially safe (plain `echo`, for instance) before the
  // permission callback is consulted, so gating a no-op command proves
  // nothing about whether the gate works.
  console.log("Turn 1: run a state-changing tool");
  const first = await runTurn(
    { cwd, operatorEnvKeys, approvals, sessionKey: "smoke-thread", postApproval },
    timeline as unknown as Timeline,
    {
      prompt:
        "Use the Bash tool to run exactly: touch /tmp/csm-smoke-ok && echo claude-slack-mirror-smoke-ok",
    },
  );

  assert(first.sessionId, `session id captured (${first.sessionId ?? "none"})`);
  assert(gated.length > 0, `approval gate fired (tools: ${gated.join(", ") || "none"})`);
  assert(timeline.tasks.length > 0, `task cards emitted (${timeline.tasks.length})`);
  assert(
    timeline.tasks.every((t) => !t.title.startsWith("toolu_")),
    "task titles are tool names, not raw ids",
  );
  assert(
    first.finalText.includes("claude-slack-mirror-smoke-ok") || timeline.texts.length > 0,
    "assistant produced text",
  );

  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const transcript = resolve(homedir(), ".claude/projects", encoded, `${first.sessionId}.jsonl`);
  assert(existsSync(transcript), `transcript written where the CLI looks: ${transcript}`);

  console.log("\nTurn 2: resume the same session");
  const timeline2 = new StubTimeline();
  const second = await runTurn(
    { cwd, operatorEnvKeys, approvals, sessionKey: "smoke-thread", postApproval },
    timeline2 as unknown as Timeline,
    {
      prompt: "What exact string did you echo a moment ago? Reply with just that string.",
      resumeSessionId: first.sessionId,
    },
  );

  assert(second.sessionId === first.sessionId, "resume kept the same session id");
  assert(
    second.finalText.includes("claude-slack-mirror-smoke-ok"),
    `resumed session retained context (got: ${second.finalText.slice(0, 80)})`,
  );

  // --- Turn 3: interrupt -------------------------------------------------
  // A runaway agent with shell access has to be stoppable, so this asserts an
  // in-flight turn actually aborts rather than running to completion.
  console.log("\nTurn 3: interrupt a long-running turn");
  const timeline3 = new StubTimeline();
  const startedAt = Date.now();
  let closed = false;

  const third = await runTurn(
    {
      cwd,
      operatorEnvKeys,
      approvals,
      sessionKey: "smoke-interrupt",
      postApproval,
      onQuery: (handle) => {
        // Give the turn a moment to actually start before aborting it.
        setTimeout(() => {
          closed = true;
          handle.close();
        }, 4000);
      },
    },
    timeline3 as unknown as Timeline,
    { prompt: "Use the Bash tool to run exactly: sleep 45 && echo should-not-finish" },
  );

  const elapsed = Date.now() - startedAt;
  assert(closed, "close() was invoked");
  assert(third.interrupted, "run reported interrupted");
  assert(elapsed < 40_000, `returned promptly (${Math.round(elapsed / 1000)}s, well under the 45s sleep)`);
  assert(
    !third.finalText.includes("should-not-finish"),
    "the interrupted command did not complete",
  );

  console.log(
    process.exitCode ? "\nFAILURES above." : "\nAll agent-path assertions passed.",
  );
}

main().catch((error) => {
  console.error("\nFAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
