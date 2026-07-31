#!/usr/bin/env node
/**
 * Standalone read-only session mirror.
 *
 * Same tail as the service uses, but with no binding: this only ever *reads*.
 * Slack messages in the thread will not drive the session, and no model
 * credentials are needed — only a Slack token. Use it to follow a run you
 * don't want anyone steering from a phone.
 *
 * For a two-way window, use the `mirror <session-id>` command in a thread
 * instead, which also binds the session so Slack messages resume it.
 *
 *   npx tsx scripts/mirror.ts <session-id> <channel-id> [--cwd <dir>] [--thread <ts>]
 */
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { WebClient } from "@slack/web-api";
import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { SessionMirror, formatEntry } from "../src/session/mirror.js";
import { chunkText } from "../src/slack/limits.js";

const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) loadEnvFile(envPath);

const [sessionId, channel] = process.argv.slice(2);
const cwdFlag = process.argv.indexOf("--cwd");
const threadFlag = process.argv.indexOf("--thread");
if (!sessionId || !channel) {
  console.error(
    "Usage: npx tsx scripts/mirror.ts <session-id> <channel-id> [--cwd <dir>] [--thread <ts>]",
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) {
    console.error("SLACK_BOT_TOKEN not set");
    process.exit(1);
  }
  const client = new WebClient(token);

  const info = await getSessionInfo(sessionId);
  const cwd = cwdFlag !== -1 ? process.argv[cwdFlag + 1]! : info?.cwd;
  if (!cwd) {
    console.error("Could not determine the session's directory; pass --cwd");
    process.exit(1);
  }

  const title = info?.customTitle ?? info?.summary ?? "untitled";
  let threadTs: string;
  if (threadFlag !== -1) {
    threadTs = process.argv[threadFlag + 1]!;
    await client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: `:eyes: *Mirroring* \`${sessionId}\` — read-only.`,
    });
  } else {
    const root = await client.chat.postMessage({
      channel,
      text: `:eyes: *Mirroring* \`${sessionId}\`\n_${title}_\n\nRead-only — this cannot run anything.`,
    });
    threadTs = root.ts as string;
  }

  const mirror = new SessionMirror({
    sessionId,
    cwd,
    // If the thread is also bound to this session, the service streams its
    // own turns live; relaying them again here would duplicate every reply.
    skipOwnTurns: true,
    onEntry: async (entry) => {
      const rendered = formatEntry(entry);
      if (!rendered) return;
      for (const piece of chunkText(rendered)) {
        await client.chat
          .postMessage({ channel, thread_ts: threadTs, markdown_text: piece })
          .catch((error) => console.error("post failed:", error.message));
      }
    },
  });
  mirror.start();
  console.log(`mirroring ${mirror.path}\n  -> ${channel} thread ${threadTs}\n  (ctrl-c to stop)`);

  process.on("SIGINT", () => {
    mirror.stop();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
