#!/usr/bin/env node
/**
 * Slack rendering smoke test.
 *
 * Drives the Timeline and approval-card layers against the real Slack API
 * without involving the agent, a model, or a human. Catches the class of bug
 * that only shows up on live calls — e.g. `streaming_mode_mismatch` from
 * mixing chunk and top-level text forms — in seconds rather than a full
 * round-trip through a Claude turn.
 *
 * Usage:
 *   npx tsx scripts/smoke-slack.ts <channel-id>
 *
 * The channel is the app's DM with you (starts with D...). It posts a few
 * visible test messages there.
 */
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { WebClient } from "@slack/web-api";
import { Timeline } from "../src/slack/timeline.js";
import { approvalBlocks, resolvedApprovalBlocks } from "../src/slack/blocks.js";

const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) loadEnvFile(envPath);

const channel = process.argv[2];
if (!channel) {
  console.error("Usage: npx tsx scripts/smoke-slack.ts <channel-id>");
  process.exit(1);
}

const token = process.env.SLACK_BOT_TOKEN;
if (!token) {
  console.error("SLACK_BOT_TOKEN not set (check .env)");
  process.exit(1);
}

const client = new WebClient(token);

function step(name: string): void {
  console.log(`  ✓ ${name}`);
}

async function main(): Promise<void> {
  console.log("Slack rendering smoke test\n");

  // Root message the stream threads under, so the test stays tidy.
  const root = await client.chat.postMessage({
    channel,
    text: "claude-slack-mirror smoke test",
  });
  const threadTs = root.ts as string;
  step("posted thread root");

  const timeline = new Timeline(client, channel, threadTs);

  await timeline.start();
  step("chat.startStream (task_display_mode: timeline)");

  await timeline.text("Streaming **markdown** via a chunk.");
  step("appendStream markdown_text chunk");

  await timeline.task({
    id: "smoke-1",
    title: "Read",
    status: "in_progress",
    details: "README.md",
  });
  step("task card -> in_progress");

  await timeline.task({
    id: "smoke-1",
    title: "Read",
    status: "complete",
    details: "README.md",
  });
  step("task card -> complete");

  await timeline.task({
    id: "smoke-2",
    title: "Bash",
    status: "error",
    details: "exit 1",
  });
  step("task card -> error");

  // Oversized payload: previously this failed the call outright.
  const big =
    "Chunking check. " +
    "The quick brown fox jumps over the lazy dog. ".repeat(400) +
    "\n\n```js\n" + "const x = 1;\n".repeat(300) + "```\n" +
    "Tail after a long fenced block.";
  await timeline.text(big);
  step(`oversized text (${big.length} chars) chunked and delivered`);

  // Closing with interactive blocks is the approval-gate path.
  const request = {
    id: "smoke-approval",
    sessionKey: "smoke",
    toolName: "Bash",
    toolInput: { command: "ls -la /tmp" },
    createdAt: Date.now(),
    scope: "Bash(ls)",
  };
  await timeline.stop({ blocks: approvalBlocks(request) });
  step("stopStream with approval blocks");

  // And the post-decision replacement rendering.
  await client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text: "resolved approval preview",
    blocks: resolvedApprovalBlocks(request, "allow-once", undefined) as never,
  });
  step("resolved approval card");

  console.log("\nAll Slack calls succeeded. Check the thread to eyeball rendering.");
}

main().catch((error) => {
  console.error("\nFAILED:", error instanceof Error ? error.message : error);
  if (typeof error === "object" && error && "data" in error) {
    console.error("Slack error data:", JSON.stringify((error as { data: unknown }).data));
  }
  process.exit(1);
});
