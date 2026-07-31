#!/usr/bin/env node
/**
 * Live end-to-end approval test.
 *
 * The one path that can't be simulated: `block_actions` payloads originate in
 * Slack's UI, so a real human has to tap a real button. This script drives
 * everything else — it starts a turn, renders the card into Slack with an
 * @-mention so a phone push fires, waits for the tap, and asserts the agent
 * resumed with the decision.
 *
 * Stop the main server first; both would otherwise handle the same events.
 *
 * Usage:
 *   npx tsx scripts/live-approval-test.ts <channel-id> <user-id>
 */
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import bolt from "@slack/bolt";
import { ApprovalRegistry } from "../src/approval/registry.js";
import { runTurn } from "../src/session/runner.js";
import { readEnvFileKeys } from "../src/config.js";
import { Timeline } from "../src/slack/timeline.js";
import { decodeApprovalValue } from "../src/slack/encoding.js";
import { APPROVAL_ACTION_ID, resolvedApprovalBlocks } from "../src/slack/blocks.js";

const { App } = bolt;

const envPath = resolve(process.cwd(), ".env");
const operatorEnvKeys = readEnvFileKeys(envPath);
if (existsSync(envPath)) loadEnvFile(envPath);

const channel = process.argv[2];
const notifyUserId = process.argv[3];
if (!channel || !notifyUserId) {
  console.error("Usage: npx tsx scripts/live-approval-test.ts <channel-id> <user-id>");
  process.exit(1);
}

const cwd = process.env.AGENTLINE_CWD ?? process.cwd();

async function main(): Promise<void> {
  const app = new App({
    token: process.env.SLACK_BOT_TOKEN!,
    appToken: process.env.SLACK_APP_TOKEN!,
    socketMode: true,
  });

  const approvals = new ApprovalRegistry(30 * 60_000); // 30 min to tap

  app.action(
    { block_id: new RegExp(`^${APPROVAL_ACTION_ID}:`) },
    async ({ ack, body, action, client }) => {
      await ack();
      const payload = decodeApprovalValue((action as { value?: string }).value);
      if (!payload) return;
      const request = approvals.resolve(payload.approvalId, payload.decision);
      if (!request) return;
      console.log(`TAPPED ${payload.decision} for ${request.toolName}`);
      const b = body as { message?: { ts?: string }; channel?: { id?: string }; user?: { id?: string } };
      if (b.channel?.id && b.message?.ts) {
        await client.chat.update({
          channel: b.channel.id,
          ts: b.message.ts,
          text: `Approval ${payload.decision}`,
          blocks: resolvedApprovalBlocks(request, payload.decision, b.user?.id) as never,
        });
      }
    },
  );

  await app.start();
  console.log("LISTENING for button taps");

  const root = await app.client.chat.postMessage({
    channel,
    text: "agentline live approval test",
  });
  const threadTs = root.ts as string;
  const timeline = new Timeline(app.client, channel, threadTs);

  const postApproval = async (blocks: Parameters<typeof timeline.blocks>[0]) => {
    if (timeline.isOpen) {
      await timeline.stop({ blocks });
    } else {
      await app.client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: `<@${notifyUserId}> approval required`,
        blocks: blocks as never,
      });
    }
    console.log("AWAITING TAP — approval card posted to Slack");
  };

  const result = await runTurn(
    { cwd, operatorEnvKeys, approvals, sessionKey: "live-thread", notifyUserId, postApproval },
    timeline,
    {
      prompt:
        "Use the Bash tool to run exactly: touch /tmp/agentline-live-ok && echo live-approval-ok",
    },
  );

  await timeline.stop({ markdown: "_live approval test complete_" });

  const ok = result.finalText.includes("live-approval-ok") || existsSync("/tmp/agentline-live-ok");
  console.log(ok ? "RESULT pass — agent resumed after tap" : "RESULT fail — agent did not complete");
  console.log(`SESSION ${result.sessionId}`);
  await app.stop();
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error("RESULT fail —", error instanceof Error ? error.message : error);
  process.exit(1);
});
