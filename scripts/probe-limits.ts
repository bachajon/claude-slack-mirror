#!/usr/bin/env node
/** Probe Slack's real streaming limits: per-chunk vs cumulative. */
import { loadEnvFile } from "node:process";
import { WebClient } from "@slack/web-api";

loadEnvFile(`${process.env.HOME}/claude-slack-mirror/.env`);
const client = new WebClient(process.env.SLACK_BOT_TOKEN!);
const channel = process.env.CSM_PROBE_CHANNEL;
if (!channel) {
  console.error("Set CSM_PROBE_CHANNEL to a Slack channel or DM id before running this probe.");
  process.exit(1);
}

async function openStream(label: string): Promise<string> {
  const root = await client.chat.postMessage({ channel, text: `probe: ${label}` });
  const res = await client.chat.startStream({
    channel,
    thread_ts: root.ts as string,
    task_display_mode: "timeline",
  });
  return res.ts as string;
}

async function tryAppend(ts: string, size: number): Promise<string | null> {
  try {
    await client.chat.appendStream({
      channel,
      ts,
      chunks: [{ type: "markdown_text", text: "x".repeat(size) }] as never,
    });
    return null;
  } catch (error) {
    return (error as { data?: { error?: string } })?.data?.error ?? String(error);
  }
}

async function main(): Promise<void> {
  // A: largest single chunk that succeeds on a fresh stream.
  console.log("=== A: per-chunk limit ===");
  for (const size of [3500, 3000, 2500, 2000, 1500]) {
    const ts = await openStream(`single ${size}`);
    const err = await tryAppend(ts, size);
    console.log(`  single append ${size}: ${err ?? "OK"}`);
    await client.chat.stopStream({ channel, ts }).catch(() => {});
    if (!err) break;
  }

  // B: cumulative ceiling using chunks known to be individually fine.
  console.log("\n=== B: cumulative limit (1000-char appends) ===");
  const ts = await openStream("cumulative");
  let total = 0;
  for (let i = 0; i < 60; i += 1) {
    const err = await tryAppend(ts, 1000);
    if (err) {
      console.log(`  FAILED at cumulative ${total} chars: ${err}`);
      break;
    }
    total += 1000;
    if (total % 5000 === 0) console.log(`  ok at ${total}`);
    await new Promise((r) => setTimeout(r, 120));
  }
  if (total >= 60000) console.log(`  no failure through ${total} chars`);
  await client.chat.stopStream({ channel, ts }).catch(() => {});
}

main().catch((e) => {
  console.error("probe error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
