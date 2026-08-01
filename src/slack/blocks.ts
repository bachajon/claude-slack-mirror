import type { AnyBlock } from "@slack/types";
import type { ApprovalRequest } from "../approval/registry.js";
import { encodeApprovalValue, encodeTakeoverValue } from "./encoding.js";

export const APPROVAL_ACTION_ID = "claude-slack-mirror_approval";
export const TAKEOVER_ACTION_ID = "claude-slack-mirror_takeover";

/**
 * Shown when a Slack turn would collide with another live driver on the same
 * session (see docs/session-locks.md). "Take over" SIGINTs the other session;
 * "Cancel" leaves it alone.
 */
export function takeoverBlocks(opts: {
  takeoverId: string;
  sessionId: string;
  holderSurface: string;
  holderPid: number;
  holderCwd?: string;
  notifyUserId?: string;
}): AnyBlock[] {
  const mention = opts.notifyUserId ? `<@${opts.notifyUserId}> ` : "";
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `${mention}:warning: *Session busy on ${opts.holderSurface}*\n` +
          `\`${opts.sessionId}\` is being driven from *${opts.holderSurface}* ` +
          `(pid ${opts.holderPid}${opts.holderCwd ? `, \`${opts.holderCwd}\`` : ""}). ` +
          `Running now would clobber the shared transcript.`,
      },
    },
    {
      type: "actions",
      block_id: `${TAKEOVER_ACTION_ID}:${opts.takeoverId}`,
      elements: [
        {
          type: "button",
          style: "danger",
          text: { type: "plain_text", text: "Take over" },
          action_id: `${TAKEOVER_ACTION_ID}_go`,
          value: encodeTakeoverValue({ takeoverId: opts.takeoverId, decision: "go" }),
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Cancel" },
          action_id: `${TAKEOVER_ACTION_ID}_cancel`,
          value: encodeTakeoverValue({ takeoverId: opts.takeoverId, decision: "cancel" }),
        },
      ],
    },
  ] as AnyBlock[];
}

/** Replacement blocks once a take-over is decided, so the buttons don't dangle. */
export function resolvedTakeoverBlocks(
  outcome: "go" | "cancel" | "expired",
  userId?: string,
): AnyBlock[] {
  const by = userId ? ` by <@${userId}>` : "";
  const text =
    outcome === "go"
      ? `:white_check_mark: *Took over${by}* — interrupted the other session and ran your turn.`
      : outcome === "cancel"
        ? `:no_entry: *Cancelled${by}* — left the other session alone.`
        : `:hourglass: *Expired* — no response, so I left the other session alone.`;
  return [{ type: "section", text: { type: "mrkdwn", text } }] as AnyBlock[];
}

const MAX_PREVIEW = 900;

/** Render a tool's input compactly enough to fit in a Slack block. */
export function summarizeToolInput(toolName: string, input: unknown): string {
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;
    // AskUserQuestion: show the question text, not raw JSON.
    if (toolName === "AskUserQuestion") {
      const questions = record.questions;
      if (Array.isArray(questions) && questions.length > 0) {
        const q = questions[0] as Record<string, unknown>;
        if (typeof q.question === "string") return q.question;
      }
    }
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

const MAX_CARD_DETAIL = 120;

function oneLine(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length <= MAX_CARD_DETAIL ? s : `${s.slice(0, MAX_CARD_DETAIL - 1)}…`;
}

/**
 * Title + optional detail for a tool's timeline card.
 *
 * The tool name alone ("Bash") makes a useless header, so the title is the
 * human action label prefixed with the tool name — "Bash: push to origin".
 * The label is the `description` Claude attaches to a Bash call, else the
 * command / path / pattern itself. The raw command still shows on the detail
 * line, but is never duplicated into the title.
 */
export function taskCard(
  toolName: string,
  input: unknown,
): { title: string; details?: string } {
  const r = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = r[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };
  const description = pick("description");
  const detail =
    pick("command", "file_path", "path", "pattern", "query", "url") ??
    // Fall back to the first short string field rather than dumping JSON.
    Object.values(r).find((v): v is string => typeof v === "string" && v.length <= MAX_CARD_DETAIL);
  const label = description ?? detail;
  const title = label ? `${toolName}: ${oneLine(label)}` : toolName;
  const details = detail && oneLine(detail) !== oneLine(label ?? "") ? oneLine(detail) : undefined;
  return { title, details };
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

interface QuestionOption {
  label: string;
  description: string;
  preview?: string;
}

interface AskQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

/**
 * Render blocks for an `AskUserQuestion` tool call.
 *
 * Each option is shown as a button so the user can tap their choice directly
 * in Slack. The button value carries the option label back through the
 * approval system so the runner can return it to Claude as the tool answer.
 *
 * For single-question calls (the common case) each option becomes a button.
 * For multi-question calls the question texts and options are shown as
 * context but fall back to Allow / Deny because one click cannot answer
 * multiple questions simultaneously.
 */
export function userQuestionBlocks(
  request: ApprovalRequest,
  notifyUserId?: string,
): AnyBlock[] {
  const toolInput = request.toolInput as { questions?: AskQuestion[] };
  const questions = toolInput?.questions;

  // Fall back to the generic approval card if the input is malformed.
  if (!Array.isArray(questions) || questions.length === 0) {
    return approvalBlocks(request, notifyUserId);
  }

  const mention = notifyUserId ? `<@${notifyUserId}> ` : "";
  const blocks: AnyBlock[] = [];

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${i === 0 ? mention : ""}*${q.header}*\n${q.question}`,
      },
    } as AnyBlock);

    // Show option descriptions as context so the user can make an informed choice.
    const descriptive = q.options.filter((o) => o.description);
    if (descriptive.length > 0) {
      blocks.push({
        type: "context",
        elements: descriptive.slice(0, 10).map((opt) => ({
          type: "mrkdwn" as const,
          text: `*${opt.label}:* ${opt.description}`,
        })),
      } as AnyBlock);
    }
  }

  if (questions.length === 1) {
    // Single question: render each option as a button.
    // Options are capped at 4 by the SDK; Slack allows 5 per actions block,
    // leaving one slot for the Deny button.
    const q = questions[0];
    const optionElements = q.options.slice(0, 4).map((opt, idx) => ({
      type: "button" as const,
      // Slack rejects the whole payload if button text exceeds 75 chars, which
      // would make the approval card fail to post and hang the turn.
      text: { type: "plain_text" as const, text: truncate(opt.label, 75) },
      ...(idx === 0 ? { style: "primary" as const } : {}),
      action_id: `${APPROVAL_ACTION_ID}_option_${idx}`,
      value: encodeApprovalValue({
        approvalId: request.id,
        decision: "allow-once",
        userAnswer: opt.label,
      }),
    }));
    blocks.push({
      type: "actions",
      block_id: `${APPROVAL_ACTION_ID}:${request.id}`,
      elements: [
        ...optionElements,
        {
          type: "button" as const,
          text: { type: "plain_text" as const, text: "Deny" },
          style: "danger" as const,
          action_id: `${APPROVAL_ACTION_ID}_deny`,
          value: encodeApprovalValue({
            approvalId: request.id,
            decision: "deny",
          }),
        },
      ],
    } as AnyBlock);
  } else {
    // Multi-question: fall back to a simple Allow / Deny pair.
    blocks.push({
      type: "actions",
      block_id: `${APPROVAL_ACTION_ID}:${request.id}`,
      elements: [
        {
          type: "button" as const,
          text: { type: "plain_text" as const, text: "Allow" },
          style: "primary" as const,
          action_id: `${APPROVAL_ACTION_ID}_allow_once`,
          value: encodeApprovalValue({
            approvalId: request.id,
            decision: "allow-once",
          }),
        },
        {
          type: "button" as const,
          text: { type: "plain_text" as const, text: "Deny" },
          style: "danger" as const,
          action_id: `${APPROVAL_ACTION_ID}_deny`,
          value: encodeApprovalValue({
            approvalId: request.id,
            decision: "deny",
          }),
        },
      ],
    } as AnyBlock);
  }

  return blocks as AnyBlock[];
}

/**
 * Replacement blocks once a decision is made, so the buttons never dangle.
 * (OpenClaw does the same via chat.update on the original message.)
 */
export function resolvedApprovalBlocks(
  request: ApprovalRequest,
  decision: string,
  userId?: string,
  selectedAnswer?: string,
): AnyBlock[] {
  const verdict =
    decision === "deny" ? "Denied" : decision === "allow-always" ? "Always allowed" : "Allowed";
  const by = userId ? ` by <@${userId}>` : "";
  const answerSuffix = selectedAnswer ? `\nSelected: *${selectedAnswer}*` : "";
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${verdict}${by}* — \`${request.toolName}\`${answerSuffix}`,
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
