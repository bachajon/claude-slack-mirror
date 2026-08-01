import type { ApprovalDecision } from "../approval/registry.js";

/**
 * Namespaced prefix so we can cheaply tell our button payloads apart from any
 * other app's, and version them independently. Same shape OpenClaw uses
 * (`openclaw:approval:v1:`).
 */
export const APPROVAL_VALUE_PREFIX = "claude-slack-mirror:approval:v1:";

/** Slack rejects button `value` payloads longer than this. */
export const SLACK_BUTTON_VALUE_MAX = 2000;

export interface ApprovalPayload {
  approvalId: string;
  decision: ApprovalDecision;
  /** For AskUserQuestion: the option label the user selected. */
  userAnswer?: string;
}

function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return value === "allow-once" || value === "allow-always" || value === "deny";
}

export function encodeApprovalValue(payload: ApprovalPayload): string {
  const encoded = `${APPROVAL_VALUE_PREFIX}${JSON.stringify(payload)}`;
  if (encoded.length > SLACK_BUTTON_VALUE_MAX) {
    // Our payload is a uuid plus a short enum, so this should be unreachable.
    // If a future field makes it reachable, fail loudly rather than shipping a
    // value Slack will silently reject at render time.
    throw new Error(
      `Approval payload exceeds Slack's ${SLACK_BUTTON_VALUE_MAX}-char button value limit`,
    );
  }
  return encoded;
}

/** Take-over button payloads (session-lock interlock). Separate prefix so a
 *  stray approval value can never be read as a take-over and vice versa. */
export const TAKEOVER_VALUE_PREFIX = "claude-slack-mirror:takeover:v1:";

export interface TakeoverPayload {
  takeoverId: string;
  decision: "go" | "cancel";
}

export function encodeTakeoverValue(payload: TakeoverPayload): string {
  const encoded = `${TAKEOVER_VALUE_PREFIX}${JSON.stringify(payload)}`;
  if (encoded.length > SLACK_BUTTON_VALUE_MAX) {
    throw new Error(`Take-over payload exceeds Slack's ${SLACK_BUTTON_VALUE_MAX}-char button value limit`);
  }
  return encoded;
}

export function decodeTakeoverValue(value: unknown): TakeoverPayload | null {
  if (typeof value !== "string" || !value.startsWith(TAKEOVER_VALUE_PREFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.slice(TAKEOVER_VALUE_PREFIX.length));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { takeoverId, decision } = parsed as Record<string, unknown>;
  if (typeof takeoverId !== "string" || takeoverId.length === 0) return null;
  if (decision !== "go" && decision !== "cancel") return null;
  return { takeoverId, decision };
}

/**
 * Fail-closed decode: anything unexpected returns null rather than a partial
 * object. A malformed payload must never be interpreted as an approval.
 */
export function decodeApprovalValue(value: unknown): ApprovalPayload | null {
  if (typeof value !== "string" || !value.startsWith(APPROVAL_VALUE_PREFIX)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value.slice(APPROVAL_VALUE_PREFIX.length));
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) return null;
  const { approvalId, decision, userAnswer } = parsed as Record<string, unknown>;

  if (typeof approvalId !== "string" || approvalId.length === 0) return null;
  if (!isApprovalDecision(decision)) return null;

  // Preserve the AskUserQuestion selection; without this the chosen option
  // is silently dropped and never reaches Claude.
  return {
    approvalId,
    decision,
    ...(typeof userAnswer === "string" ? { userAnswer } : {}),
  };
}
