#!/usr/bin/env node
/**
 * Post a dummy AskUserQuestion card (3 options) to Slack and report the tap.
 * No agent, no gating — just renders the real option-button card and resolves.
 *
 * Stop the main server first; both would handle the same button events.
 *
 * Usage: npx tsx scripts/dummy-question.ts <channel-id> [user-id]
 */
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import bolt from "@slack/bolt";
import { decodeApprovalValue } from "../src/slack/encoding.js";
import { APPROVAL_ACTION_ID, userQuestionBlocks, resolvedApprovalBlocks } from "../src/slack/blocks.js";

const { App } = bolt;

const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) loadEnvFile(envPath);

const channel = process.argv[2];
const notifyUserId = process.argv[3];
if (!channel) {
  console.error("Usage: npx tsx scripts/dummy-question.ts <channel-id> [user-id]");
  process.exit(1);
}

const request = {
  id: "dummy-" + APPROVAL_ACTION_ID.length,
  toolName: "AskUserQuestion",
  scope: "AskUserQuestion",
  toolInput: {
    questions: [
      {
        header: "Pick a fruit",
        question: "This is a dummy approval dialog. Which option do you want?",
        multiSelect: false,
        options: [
          { label: "Apple", description: "The classic. Crunchy, reliable, always in stock." },
          { label: "Banana", description: "Portable and sweet, but bruises if you look at it wrong." },
          { label: "Cherry", description: "Small, fancy, and gone in one bite." },
        ],
      },
    ],
  },
} as const;

async function main(): Promise<void> {
  const app = new App({
    token: process.env.SLACK_BOT_TOKEN!,
    appToken: process.env.SLACK_APP_TOKEN!,
    socketMode: true,
  });

  const done = new Promise<void>((resolveDone) => {
    app.action(
      { block_id: new RegExp(`^${APPROVAL_ACTION_ID}:`) },
      async ({ ack, body, action, client }) => {
        await ack();
        const payload = decodeApprovalValue((action as { value?: string }).value);
        if (!payload) return;
        console.log(`TAPPED decision=${payload.decision} answer=${payload.userAnswer ?? "(none)"}`);
        const b = body as { message?: { ts?: string }; channel?: { id?: string }; user?: { id?: string } };
        if (b.channel?.id && b.message?.ts) {
          await client.chat.update({
            channel: b.channel.id,
            ts: b.message.ts,
            text: `Selected ${payload.userAnswer ?? payload.decision}`,
            blocks: resolvedApprovalBlocks(request, payload.decision, b.user?.id, payload.userAnswer) as never,
          });
        }
        resolveDone();
      },
    );
  });

  await app.start();
  console.log("LISTENING for button taps");

  await app.client.chat.postMessage({
    channel,
    text: notifyUserId ? `<@${notifyUserId}> dummy question` : "dummy question",
    blocks: userQuestionBlocks(request as never, notifyUserId) as never,
  });
  console.log("CARD posted — awaiting tap");

  await done;
  console.log("DONE");
  await app.stop();
  process.exit(0);
}

main().catch((error) => {
  console.error("FAIL —", error instanceof Error ? error.message : error);
  process.exit(1);
});
