import type { AnyBlock } from "@slack/types";
import type { ApprovalRequest } from "../approval/registry.js";
import { encodeApprovalValue } from "./encoding.js";

export const APPROVAL_ACTION_ID = "claude-slack-mirror_approval";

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

function denyButton(approvalId: string) {
  return {
    type: "button" as const,
    text: { type: "plain_text" as const, text: "Deny" },
    style: "danger" as const,
    action_id: `${APPROVAL_ACTION_ID}_deny`,
    value: encodeApprovalValue({ approvalId, decision: "deny" }),
  };
}

/**
 * Render blocks for an `AskUserQuestion` tool call.
 *
 * Every question renders its options as buttons the user taps directly in
 * Slack; the button value carries the option label (and, for multi-question
 * calls, which question it answers) back through the approval system.
 *
 * Multi-question calls accumulate answers server-side — a click on one
 * question's option records it and re-renders this card (via `answered`)
 * marking that question done; the tool only unblocks once every question has
 * an answer. Radio/select menus would be tidier but their option `value` is
 * capped at 75 chars, too small for our payload, so buttons carry it instead.
 */
export function userQuestionBlocks(
  request: ApprovalRequest,
  notifyUserId?: string,
  /** Answers chosen so far, by question index — marks answered questions done. */
  answered?: Record<number, string>,
): AnyBlock[] {
  const toolInput = request.toolInput as { questions?: AskQuestion[] };
  const questions = toolInput?.questions;

  // Fall back to the generic approval card if the input is malformed.
  if (!Array.isArray(questions) || questions.length === 0) {
    return approvalBlocks(request, notifyUserId);
  }

  const mention = notifyUserId ? `<@${notifyUserId}> ` : "";
  const multi = questions.length > 1;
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

    // Already answered: show the choice, drop the buttons.
    const chosen = answered?.[i];
    if (chosen !== undefined) {
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn" as const, text: `:white_check_mark: Selected: *${chosen}*` }],
      } as AnyBlock);
      continue;
    }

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

    // Options are capped at 4 by the SDK. Single-question keeps Deny in the
    // same row (Slack allows 5 per block); multi-question gets one Deny below.
    const optionElements = q.options.slice(0, 4).map((opt, idx) => ({
      type: "button" as const,
      // Slack rejects the whole payload if button text exceeds 75 chars, which
      // would make the approval card fail to post and hang the turn.
      text: { type: "plain_text" as const, text: truncate(opt.label, 75) },
      ...(idx === 0 ? { style: "primary" as const } : {}),
      action_id: `${APPROVAL_ACTION_ID}_q${i}_option_${idx}`,
      value: encodeApprovalValue({
        approvalId: request.id,
        decision: "allow-once",
        userAnswer: opt.label,
        ...(multi ? { questionIndex: i } : {}),
      }),
    }));
    blocks.push({
      type: "actions",
      // block_ids must be unique per message, so scope multi-question rows by index.
      block_id: `${APPROVAL_ACTION_ID}:${request.id}${multi ? `:q${i}` : ""}`,
      elements: multi ? optionElements : [...optionElements, denyButton(request.id)],
    } as AnyBlock);
  }

  if (multi) {
    blocks.push({
      type: "actions",
      block_id: `${APPROVAL_ACTION_ID}:${request.id}`,
      elements: [denyButton(request.id)],
    } as AnyBlock);
  }

  return blocks as AnyBlock[];
}

/**
 * Title + optional detail for a background task's timeline card.
 *
 * Background tasks (sub-agents, workflows, monitors, shell commands) are
 * surfaced in Claude's "Background tasks" panel. This mirrors them as Slack
 * timeline task cards alongside the normal tool-use cards, giving the same
 * insight the Claude desktop UI provides.
 */
export function bgTaskCard(task: {
  description: string;
  subagent_type?: string;
  task_type?: string;
  workflow_name?: string;
}): { title: string; details?: string } {
  const { description, subagent_type, task_type, workflow_name } = task;

  if (workflow_name) {
    return {
      title: `Workflow: ${oneLine(workflow_name)}`,
      details: description ? oneLine(description) : undefined,
    };
  }

  if (subagent_type) {
    return {
      title: `Agent: ${oneLine(subagent_type)}`,
      details: description ? oneLine(description) : undefined,
    };
  }

  const typeLabel =
    task_type === "shell"
      ? "Shell"
      : task_type === "monitor"
        ? "Monitor"
        : task_type === "workflow" || task_type === "local_workflow"
          ? "Workflow"
          : task_type
            ? `${task_type.charAt(0).toUpperCase()}${task_type.slice(1)}`
            : "Task";

  const title = description ? `${typeLabel}: ${oneLine(description)}` : typeLabel;
  return { title };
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
  /** Multi-question answers keyed by question text, shown one per line. */
  answers?: Record<string, string>,
): AnyBlock[] {
  const verdict =
    decision === "deny" ? "Denied" : decision === "allow-always" ? "Always allowed" : "Allowed";
  const by = userId ? ` by <@${userId}>` : "";
  const answerSuffix =
    answers && Object.keys(answers).length > 0
      ? "\n" +
        Object.entries(answers)
          .map(([q, a]) => `• ${q} → *${a}*`)
          .join("\n")
      : selectedAnswer
        ? `\nSelected: *${selectedAnswer}*`
        : "";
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
