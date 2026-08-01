import { listSessions } from "@anthropic-ai/claude-agent-sdk";
import { existsSync } from "node:fs";
import { conflict, release } from "../session/lock.js";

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
  /** Working directory for this thread's sessions (see the `project` command). */
  cwd?: string;
}

export interface CommandContext {
  cwd: string;
  /** Stop mirroring; returns false if nothing was running. */
  stopMirror: () => boolean;
  /** Session currently mirrored into this thread, if any. */
  currentSessionId: () => Promise<string | undefined>;
  overrides: ThreadOverrides;
}

export interface CommandResult {
  /** Message to post back, if the command answers directly. */
  text?: string;
  /**
   * Prompt to run against the agent instead of replying. Used by commands
   * that are really instructions to Claude Code itself (`/compact`), which
   * have to go through a turn rather than being answered here.
   */
  prompt?: string;
}

const HELP = `*claude-slack-mirror commands*

\`help\` — this message
\`sessions\` — list recent Claude sessions in this project
\`unmirror\` — stop mirroring an attached session in this thread
\`takeover\` — evict another surface (e.g. desktop) holding this session so you can drive it from Slack
\`model <opus|sonnet|haiku|…>\` — set the model for this thread
\`mode <default|plan|acceptEdits|auto|dontAsk>\` — set the permission mode
\`project <path>\` — work in a different directory (new threads only)
\`compact\` — summarize the conversation to free up context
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
      text: `*Recent sessions in* \`${ctx.cwd}\`\n\n${lines.join("\n")}\n\n_Attach one from the CLI with the_ \`attach-slack\` _skill._`,
    };
  }

  if (/^mirror\b/i.test(input)) {
    // Attach is initiated from the CLI now, not here: letting the Slack UI
    // create threads made it trivial to spawn threads bound to nothing. Point
    // to the skill instead.
    return {
      text:
        "Attaching a session is done from the CLI now, not Slack — run the " +
        "`attach-slack` skill (or `node scripts/attach.mjs`) in the Claude " +
        "session you want to mirror. That keeps every thread mapped to a real " +
        "session. Use `unmirror` here to stop an attached thread.",
    };
  }

  if (/^unmirror$/i.test(input)) {
    return {
      text: ctx.stopMirror()
        ? "Stopped mirroring."
        : "Nothing is being mirrored in this thread.",
    };
  }

  if (/^take[\s-]?over$/i.test(input)) {
    const sessionId = await ctx.currentSessionId();
    if (!sessionId) {
      return { text: "No session is attached to this thread — nothing to take over." };
    }
    const other = conflict(sessionId, "slack");
    if (!other) {
      return { text: "Nothing to take over — no other surface is live on this session." };
    }
    // Per-session eviction: SIGTERM only this session's process, sparing every
    // sibling session under the same desktop app. It exits gracefully (its
    // SessionEnd hook releases the claim). See docs/session-locks.md.
    try {
      process.kill(other.pid, "SIGTERM");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
        return { text: `Couldn't take over: ${(e as Error).message}` };
      }
      // ESRCH: it already exited; fall through to clear its stale claim.
    }
    // Clear its claim now so the next prompt isn't gated on the other surface's
    // async shutdown. We just SIGTERM'd that exact pid, so removing its record
    // is safe. ponytail: conflict() already ignores the dead pid; this only
    // closes the race where the process hasn't finished exiting yet.
    release(sessionId, { surface: other.surface, pid: other.pid });
    return {
      text:
        `Took over from ${other.surface} (pid ${other.pid}). Send your prompt to drive from Slack.\n` +
        `⚠️ That ${other.surface} tab is now stale — refreshing or prompting it reopens the same session and risks a clobber.`,
    };
  }

  const project = /^project\s+(\S+)$/i.exec(input);
  if (project) {
    const path = project[1]!;
    if (await ctx.currentSessionId()) {
      return {
        text:
          "This thread already has a session, and a session's directory is fixed " +
          "for its lifetime. Start a fresh thread and set `project` there.",
      };
    }
    // Validated where the agent actually runs: in the container, only mounted
    // paths exist, so this check reflects what a turn could really reach.
    if (!existsSync(path)) {
      return {
        text:
          `\`${path}\` doesn't exist here. If you run claude-slack-mirror in Docker, only ` +
          "mounted paths are reachable — add the project to docker-compose.yml volumes.",
      };
    }
    ctx.overrides.cwd = path;
    return { text: `New sessions in this thread will run in \`${path}\`.` };
  }
  if (/^project$/i.test(input)) {
    return {
      text: `Working directory for new sessions: \`${ctx.overrides.cwd ?? ctx.cwd}\`.`,
    };
  }

  if (/^compact$/i.test(input)) {
    // Claude Code's own slash command; it must run as a turn, not be answered
    // here. (Restored after an earlier splice-edit deleted this block — see
    // the regression test in scripts/test-limits.ts.)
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
