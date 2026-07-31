import { listSessions, getSessionInfo, forkSession } from "@anthropic-ai/claude-agent-sdk";
import { backfillSummary } from "../session/backfill.js";

/**
 * Text commands.
 *
 * Deliberately not Slack slash commands: a leading `/` is intercepted by
 * Slack's own command handling (`/help` opens Slack help and never reaches the
 * app), and registering real ones would require a manifest change plus an app
 * reinstall. Bare words in a DM avoid both.
 *
 * Every pattern is anchored so ordinary prose is never swallowed — "help me
 * debug this" is a prompt, "help" is a command.
 */

export interface ThreadOverrides {
  model?: string;
  permissionMode?: "default" | "plan" | "acceptEdits" | "auto" | "dontAsk";
}

export interface CommandContext {
  cwd: string;
  /** Bind this thread to an existing session, in the directory it lives in. */
  attach: (sessionId: string, cwd: string) => Promise<void>;
  /** Currently bound session, if any. */
  currentSessionId: () => Promise<string | undefined>;
  overrides: ThreadOverrides;
}

export interface CommandResult {
  /** Message to post back, if the command answers directly. */
  text?: string;
  /** Follow-up message posted after `text` (used to show session history). */
  followUp?: string;
  /**
   * Prompt to run against the agent instead of replying. Used by commands
   * that are really instructions to Claude Code itself (`/compact`), which
   * have to go through a turn rather than being answered here.
   */
  prompt?: string;
}

const HELP = `*agentline commands*

\`help\` — this message
\`sessions\` — list recent Claude sessions in this project
\`attach <session-id>\` — branch an existing session into this thread
\`attach <session-id> --here\` — write to it directly instead of branching
\`model <opus|sonnet|haiku|…>\` — set the model for this thread
\`mode <default|plan|acceptEdits|auto|dontAsk>\` — set the permission mode
\`stop\` — interrupt the running turn

Anything else is sent to the agent as a prompt.`;

/**
 * Permission modes offered here.
 *
 * `bypassPermissions` is deliberately absent: it approves every tool call, so
 * nothing would ever reach Slack and the approval gate — the reason this
 * project exists — would be silently gone. Anyone who genuinely wants that can
 * set it in their own settings, where the choice is explicit.
 */
const MODES = new Set(["default", "plan", "acceptEdits", "auto", "dontAsk"]);

function formatAge(ms: number): string {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/**
 * Returns a result when the text is a command, or null to treat it as a
 * prompt for the agent.
 */
export async function handleCommand(
  text: string,
  ctx: CommandContext,
): Promise<CommandResult | null> {
  const input = text.trim();

  if (/^help$/i.test(input)) return { text: HELP };

  if (/^sessions$/i.test(input)) {
    const sessions = await listSessions({ dir: ctx.cwd, limit: 10 });
    if (sessions.length === 0) {
      return { text: `No sessions found for \`${ctx.cwd}\`.` };
    }
    const current = await ctx.currentSessionId();
    const lines = sessions.map((s) => {
      const marker = s.sessionId === current ? "*→*" : "•";
      const title = (s.customTitle ?? s.summary ?? s.firstPrompt ?? "untitled").slice(0, 60);
      return `${marker} \`${s.sessionId}\`\n   ${title} — ${formatAge(s.lastModified)}`;
    });
    return {
      text: `*Recent sessions in* \`${ctx.cwd}\`\n\n${lines.join("\n")}\n\n_Use_ \`attach <session-id>\` _to continue one here._`,
    };
  }

  const attach = /^attach\s+([0-9a-f-]{36})\s*(--here)?$/i.exec(input);
  if (attach) {
    const sessionId = attach[1]!;
    const inPlace = Boolean(attach[2]);
    // Search every project, not just this one: the session you want to adopt
    // often belongs to a different directory (a desktop-app conversation, a
    // different repo). Omitting `dir` makes the SDK search all of them.
    const info = await getSessionInfo(sessionId);
    if (!info) {
      return {
        text:
          `No session \`${sessionId}\` found on this machine.\n` +
          "Run `sessions` to list recent ones for this project.",
      };
    }

    // Sessions are keyed by encoded cwd, so the thread has to run turns in the
    // directory the session belongs to — otherwise `resume` looks in the wrong
    // place and silently starts a fresh conversation.
    const sessionCwd = info.cwd ?? ctx.cwd;
    const title = info.customTitle ?? info.summary ?? "untitled";
    const elsewhere =
      sessionCwd !== ctx.cwd
        ? `\n:file_folder: Runs in \`${sessionCwd}\`, where that session lives.`
        : "";

    if (inPlace) {
      await ctx.attach(sessionId, sessionCwd);
      const inPlaceHistory = await backfillSummary({
        sessionId,
        cwd: sessionCwd,
      }).catch(() => null);
      return {
        followUp: inPlaceHistory ?? undefined,
        text:
          `Attached *in place* to \`${sessionId}\`\n_${title}_${elsewhere}\n\n` +
          ":warning: This thread now writes to that transcript directly. If any " +
          "other surface (a terminal, the desktop app) is using it at the same " +
          "time, both are appending to one file with no locking and the history " +
          "will interleave. Prefer plain `attach` unless you know it's idle.",
      };
    }

    // Branch by default. Attaching in place to a session that another surface
    // is actively writing corrupts both views — there is no locking on the
    // transcript — and that is the common case, since the session you want to
    // adopt is usually the one you were just using.
    const fork = await forkSession(sessionId, {
      dir: sessionCwd,
      title: `${title} (slack)`,
    });
    await ctx.attach(fork.sessionId, sessionCwd);
    // Show where the session left off, so the thread has context without
    // anyone having to remember what the conversation was about.
    const history = await backfillSummary({
      sessionId,
      cwd: sessionCwd,
    }).catch(() => null);
    return {
      followUp: history ?? undefined,
      text:
        `Branched \`${sessionId}\`\n_${title}_${elsewhere}\n\n` +
        `This thread continues as \`${fork.sessionId}\` with the full history ` +
        "copied. The original is untouched, so whatever else is using it keeps " +
        "working.\n\n" +
        `_Resume the branch locally:_ \`cd ${sessionCwd} && claude --resume ${fork.sessionId}\`\n` +
        "_Use_ `attach <id> --here` _to write to the original instead._",
    };
  }
  if (/^attach\b/i.test(input)) {
    return { text: "Usage: `attach <session-id>` — run `sessions` to see ids." };
  }

  if (/^compact$/i.test(input)) {
    // Claude Code's own slash command; it must run as a turn.
    return { prompt: "/compact" };
  }

  const model = /^model\s+(\S+)$/i.exec(input);
  if (model) {
    ctx.overrides.model = model[1]!;
    return { text: `Model for this thread set to \`${model[1]}\`.` };
  }
  if (/^model$/i.test(input)) {
    return {
      text: ctx.overrides.model
        ? `Model for this thread: \`${ctx.overrides.model}\`.`
        : "Using the default model. Set one with `model <name>`.",
    };
  }

  const mode = /^mode\s+(\S+)$/i.exec(input);
  if (mode) {
    const value = mode[1]!;
    if (!MODES.has(value)) {
      return { text: `Unknown mode \`${value}\`. One of: ${[...MODES].join(", ")}.` };
    }
    ctx.overrides.permissionMode = value as ThreadOverrides["permissionMode"];
    const notes: Record<string, string> = {
      acceptEdits:
        "\n:warning: File edits are auto-approved — they no longer prompt in Slack.",
      plan: "\nThe agent will explore and plan without editing files.",
      auto:
        "\n:robot_face: A model classifier now approves or denies most calls, so far fewer" +
        " cards reach Slack. Useful against approval fatigue, but the human gate is" +
        " weaker — the classifier, not you, is deciding.",
      dontAsk:
        "\n:lock: Anything not pre-approved is denied outright rather than prompting." +
        " Nothing will ask you; the agent just can't use those tools.",
    };
    return {
      text: `Permission mode for this thread set to \`${value}\`.${notes[value] ?? ""}`,
    };
  }
  if (/^mode$/i.test(input)) {
    return {
      text: `Permission mode: \`${ctx.overrides.permissionMode ?? "default"}\`. One of: ${[...MODES].join(", ")}.`,
    };
  }

  return null;
}
