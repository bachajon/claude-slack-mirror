import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { MAX_TEXT_CHUNK } from "../slack/limits.js";

/**
 * Render the tail of an existing session for posting into a Slack thread.
 *
 * Deliberately a *window*, never a dump. Sessions routinely run to megabytes —
 * the one this project was developed in reached 4.6MB — which is orders of
 * magnitude past what Slack accepts, and posting it would bury the thread even
 * if the API allowed it. The goal is enough context to know where you left
 * off, not a transcript.
 */

const DEFAULT_TURNS = 6;
const MAX_LINE = 400;

export interface BackfillOptions {
  sessionId: string;
  cwd: string;
  /** How many recent user/assistant exchanges to include. */
  turns?: number;
}

function oneLine(text: string, max = MAX_LINE): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/** Extract readable text from a message's content, ignoring tool plumbing. */
function readableText(message: unknown): { role: string; text: string; tools: string[] } | null {
  const m = message as { role?: string; content?: unknown };
  if (!m?.role) return null;

  const content = m.content;
  if (typeof content === "string") return { role: m.role, text: content, tools: [] };
  if (!Array.isArray(content)) return null;

  const parts: string[] = [];
  const tools: string[] = [];
  for (const block of content as { type?: string; text?: string; name?: string }[]) {
    if (block.type === "text" && block.text) parts.push(block.text);
    else if (block.type === "tool_use" && block.name) tools.push(block.name);
    // tool_result blocks are intentionally skipped: they're usually large,
    // usually machine-facing, and rarely what you need to re-orient.
  }
  const text = parts.join("\n").trim();
  if (!text && tools.length === 0) return null;
  return { role: m.role, text, tools };
}

/**
 * Render the last `limit` messages of a session as Slack-ready text, for the
 * one-time replay when `attach` binds a thread.
 *
 * Unlike backfillSummary this is not squeezed into a single Slack message — the
 * caller chunks the result — because attach is an explicit "show me the last N"
 * with a user-chosen depth, not a one-glance orientation. `limit` counts raw
 * transcript entries scanned; tool-plumbing turns produce no line, so the
 * number of lines shown can be smaller.
 */
export async function renderMessages(options: {
  sessionId: string;
  cwd: string;
  limit: number;
}): Promise<string | null> {
  const all = await getSessionMessages(options.sessionId, { dir: options.cwd });
  if (all.length === 0) return null;

  const lines: string[] = [];
  for (const entry of all.slice(-options.limit)) {
    const readable = readableText((entry as { message?: unknown }).message);
    if (!readable) continue;
    if (readable.role === "user") {
      if (!readable.text) continue; // skip synthetic tool-result turns
      lines.push(`*You:* ${oneLine(readable.text)}`);
    } else if (readable.role === "assistant") {
      if (readable.text) lines.push(`*Claude:* ${oneLine(readable.text)}`);
      else if (readable.tools.length) lines.push(`_ran ${[...new Set(readable.tools)].join(", ")}_`);
    }
  }
  if (lines.length === 0) return null;

  const header = `*Replaying the last ${lines.length} message(s)* (of ${all.length} total)\n\n`;
  return `${header}${lines.join("\n")}`;
}

/**
 * Returns a Slack-ready summary of a session's recent activity, or null when
 * there's nothing worth showing.
 */
export async function backfillSummary(options: BackfillOptions): Promise<string | null> {
  const turns = options.turns ?? DEFAULT_TURNS;

  // Read a bounded slice rather than the whole transcript.
  const all = await getSessionMessages(options.sessionId, { dir: options.cwd });
  if (all.length === 0) return null;

  const recent = all.slice(-turns * 4); // rough: several blocks per exchange
  const lines: string[] = [];

  for (const entry of recent) {
    const readable = readableText((entry as { message?: unknown }).message);
    if (!readable) continue;

    if (readable.role === "user") {
      // Skip synthetic tool-result turns, which carry no human intent.
      if (!readable.text) continue;
      lines.push(`*You:* ${oneLine(readable.text)}`);
    } else if (readable.role === "assistant") {
      if (readable.text) lines.push(`*Claude:* ${oneLine(readable.text)}`);
      else if (readable.tools.length) {
        lines.push(`_ran ${[...new Set(readable.tools)].join(", ")}_`);
      }
    }
  }

  if (lines.length === 0) return null;

  const kept = lines.slice(-turns * 2);
  const header = `*Where this session left off* (${all.length} messages total, showing the last ${kept.length})\n\n`;
  let body = kept.join("\n");

  // Stay inside a single Slack message; the point is orientation, not volume.
  const budget = MAX_TEXT_CHUNK - header.length - 40;
  if (body.length > budget) body = `…\n${body.slice(body.length - budget)}`;

  return `${header}${body}`;
}
