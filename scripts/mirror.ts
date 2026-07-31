#!/usr/bin/env node
/**
 * Read-only session mirror.
 *
 * Tails an existing session transcript and relays new turns into a Slack
 * thread. Deliberately one-directional and credential-free with respect to the
 * model: it never runs the agent, never spawns Claude, and needs no
 * CLAUDE_CODE_OAUTH_TOKEN or API key — only a Slack bot token. Watching a
 * session from your phone is then a strictly weaker capability than driving
 * one, which is a meaningfully different security posture: nothing here can
 * execute anything.
 *
 * Useful when a long autonomous run is happening on your machine and you want
 * to follow it without granting a remote surface the ability to steer it.
 *
 *   npx tsx scripts/mirror.ts <session-id> <channel-id> [--cwd <dir>]
 */
import { loadEnvFile } from "node:process";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { WebClient } from "@slack/web-api";
import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { chunkText } from "../src/slack/limits.js";

const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) loadEnvFile(envPath);

const [sessionId, channel] = process.argv.slice(2);
const cwdFlag = process.argv.indexOf("--cwd");
if (!sessionId || !channel) {
  console.error("Usage: npx tsx scripts/mirror.ts <session-id> <channel-id> [--cwd <dir>]");
  process.exit(1);
}

const POLL_MS = 2000;

function transcriptPath(cwd: string): string {
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return resolve(homedir(), ".claude/projects", encoded, `${sessionId}.jsonl`);
}

function renderEntry(entry: unknown): string | null {
  const d = entry as { type?: string; message?: { role?: string; content?: unknown } };
  const role = d.message?.role;
  const content = d.message?.content;
  if (!role) return null;

  const parts: string[] = [];
  const tools: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content as { type?: string; text?: string; name?: string }[]) {
      if (b.type === "text" && b.text) parts.push(b.text);
      else if (b.type === "tool_use" && b.name) tools.push(b.name);
    }
  }

  const text = parts.join("\n").trim();
  if (role === "user") return text ? `*You:* ${text}` : null;
  if (role !== "assistant") return null;
  if (text) return text;
  return tools.length ? `_${[...new Set(tools)].join(", ")}_` : null;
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
    console.error(`Could not determine the session's directory; pass --cwd`);
    process.exit(1);
  }

  const path = transcriptPath(cwd);
  if (!existsSync(path)) {
    console.error(`No transcript at ${path}`);
    process.exit(1);
  }

  const title = info?.customTitle ?? info?.summary ?? "untitled";
  const root = await client.chat.postMessage({
    channel,
    text: `:eyes: *Mirroring* \`${sessionId}\`\n_${title}_\n\nRead-only — this cannot run anything.`,
  });
  const threadTs = root.ts as string;

  // Start from the end: the point is to watch what happens next.
  let offset = statSync(path).size;
  console.log(`mirroring ${path}\n  → ${channel} thread ${threadTs}\n  (ctrl-c to stop)`);

  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      continue; // file briefly unavailable during a write
    }
    if (size <= offset) {
      // Truncation or rotation: resync rather than replaying the whole file.
      if (size < offset) offset = size;
      continue;
    }

    const buffer = await readFile(path);
    const fresh = buffer.subarray(offset).toString("utf8");
    offset = size;

    for (const line of fresh.split("\n")) {
      if (!line.trim()) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a partially-flushed final line; it'll arrive complete next poll
      }
      const rendered = renderEntry(entry);
      if (!rendered) continue;
      for (const piece of chunkText(rendered)) {
        await client.chat
          .postMessage({ channel, thread_ts: threadTs, text: piece })
          .catch((error) => console.error("post failed:", error.message));
      }
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
