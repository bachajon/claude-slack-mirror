import type { AnyBlock } from "@slack/types";
import type { ApprovalRequest } from "../approval/registry.js";
import { encodeApprovalValue } from "./encoding.js";

export const APPROVAL_ACTION_ID = "claude-slack-mirror_approval";

const MAX_PREVIEW = 900;

/** Render a tool's input compactly enough to fit in a Slack block. */
export function summarizeToolInput(toolName: string, input: unknown): string {
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;
    // Bash is the common high-stakes case; show the command verbatim.
    if (typeof record.command === "string") return record.command;
    if (typeof record.file_path === "string") return String(record.file_path);
  }
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    return String(input);
  }
}

function truncate(text: string, max = MAX_PREVIEW): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Approval card. The buttons carry the decision in their `value`, so a single
 * action handler can resolve any pending approval without server-side lookup
 * of which button was which.
 */
export function approvalBlocks(
  request: ApprovalRequest,
  /**
   * User to @-mention. A threaded card on its own may not raise a mobile
   * push, which defeats approving from a phone; the mention is what makes
   * the notification fire.
   */
  notifyUserId?: string,
): AnyBlock[] {
  const preview = truncate(summarizeToolInput(request.toolName, request.toolInput));
  const mention = notifyUserId ? `<@${notifyUserId}> ` : "";

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${mention}*Approval required* — \`${request.toolName}\``,
      },
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: "```" + preview + "```" },
    },
    {
      type: "actions",
      block_id: `${APPROVAL_ACTION_ID}:${request.id}`,
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Allow once" },
          style: "primary",
          action_id: `${APPROVAL_ACTION_ID}_allow_once`,
          value: encodeApprovalValue({
            approvalId: request.id,
            decision: "allow-once",
          }),
        },
        // Only offered when the grant can be described narrowly. A command
        // with shell metacharacters has no honest summary — `ls; rm -rf /`
        // would read as "always allow ls" — so it stays one-time only.
        ...(request.scope
          ? [
              {
                type: "button",
                text: { type: "plain_text", text: `Always allow ${request.scope}` },
                action_id: `${APPROVAL_ACTION_ID}_allow_always`,
                value: encodeApprovalValue({
                  approvalId: request.id,
                  decision: "allow-always",
                }),
              },
            ]
          : []),
        {
          type: "button",
          text: { type: "plain_text", text: "Deny" },
          style: "danger",
          action_id: `${APPROVAL_ACTION_ID}_deny`,
          value: encodeApprovalValue({
            approvalId: request.id,
            decision: "deny",
          }),
        },
      ],
    },
  ] as AnyBlock[];
}

/**
 * Replacement blocks once a decision is made, so the buttons never dangle.
 * (OpenClaw does the same via chat.update on the original message.)
 */
export function resolvedApprovalBlocks(
  request: ApprovalRequest,
  decision: string,
  userId?: string,
): AnyBlock[] {
  const verdict =
    decision === "deny" ? "Denied" : decision === "allow-always" ? "Always allowed" : "Allowed";
  const by = userId ? ` by <@${userId}>` : "";
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${verdict}${by}* — \`${request.toolName}\``,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: truncate(summarizeToolInput(request.toolName, request.toolInput), 300),
        },
      ],
    },
  ] as AnyBlock[];
}
