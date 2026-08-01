import { query } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { ApprovalRegistry } from "../approval/registry.js";
import { approvalBlocks, userQuestionBlocks, taskCard, bgTaskCard } from "../slack/blocks.js";
import { truncateDetail } from "../slack/limits.js";
import type { Timeline } from "../slack/timeline.js";
import { acquire, release, conflict } from "./lock.js";
import { midTurn } from "./mirror.js";

export interface RunnerDeps {
  cwd: string;
  /** Keys explicitly set in .env; see agentEnv(). */
  operatorEnvKeys: Set<string>;
  approvals: ApprovalRegistry;
  /**
   * Stable key for 'always allow' memory. The Slack thread, not the session
   * id: the id doesn't exist until the agent's first init message, so an
   * early approval would be filed under a placeholder and lost.
   */
  sessionKey: string;
  /** Slack user to @-mention on approval cards, so a phone push fires. */
  notifyUserId?: string;
  /**
   * Receives a handle to the running query so the turn can be aborted from
   * outside (see the interrupt path in slack/app.ts).
   */
  onQuery?: (handle: { close: () => void }) => void;
  /** Per-thread model override (see the `model` command). */
  model?: string;
  /** Per-thread permission mode (see the `mode` command). */
  permissionMode?: "default" | "plan" | "acceptEdits" | "auto" | "dontAsk";
  /** Post an approval card and return once it's visible. */
  postApproval: (blocks: ReturnType<typeof approvalBlocks>) => Promise<void>;
}

export interface RunResult {
  sessionId: string | undefined;
  finalText: string;
  /** True when the turn was aborted rather than finishing on its own. */
  interrupted: boolean;
  /** True when the conversation was compacted during this turn. */
  compacted: boolean;
  /** Image files the agent wrote this turn, for upload to Slack. */
  artifacts: string[];
}

/**
 * Build the environment for the spawned agent.
 *
 * If claude-slack-mirror is launched from inside another Claude Code session (a terminal
 * running `claude`, an SDK host, a hook), that parent injects a large set of
 * session-scoped variables: auth and routing pointed at its own short-lived
 * endpoint, feature flags, model overrides. Inheriting them breaks the child
 * in ways that are tedious to diagnose — a `ConnectionRefused` against an
 * unreachable proxy, or a silent hang when an interactive-question tool gets
 * switched on with nothing able to answer it.
 *
 * A denylist can't keep up with that set, so this inverts it: every ambient
 * CLAUDE_ or ANTHROPIC_ variable is dropped, and only the ones the operator
 * explicitly wrote in .env survive. Everything else (PATH, HOME, AWS_ vars)
 * passes through untouched.
 */
function agentEnv(operatorEnvKeys: Set<string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const isClaudeScoped =
      key.startsWith("CLAUDE_") || key.startsWith("ANTHROPIC_") || key === "CLAUDECODE";
    if (isClaudeScoped && !operatorEnvKeys.has(key)) continue;
    env[key] = value;
  }
  return env;
}

/**
 * Run one user turn against a Claude agent session, streaming into `timeline`.
 *
 * Gating strategy: we use a `canUseTool` callback rather than relying on
 * permission rules, because the Agent SDK docs are explicit that auto-approved
 * tools (allow rules, acceptEdits, bypassPermissions) skip the callback. We
 * therefore run in "default" mode with no allow rules, so every tool call
 * that isn't already remembered as "always allow" reaches us and gets a Slack
 * approval card.
 */
export async function runTurn(
  deps: RunnerDeps,
  timeline: Timeline,
  input: { prompt: string; resumeSessionId?: string },
): Promise<RunResult> {
  let sessionId = input.resumeSessionId;
  let finalText = "";
  // tool_use_id -> card label, so the completion update can reuse the tool's
  // name and argument summary instead of echoing a raw uuid.
  const taskCards = new Map<string, { title: string; details?: string }>();
  // task_id -> card label, for background tasks (sub-agents, workflows, etc.)
  const bgTasks = new Map<string, { title: string; details?: string }>();

  const canUseTool = async (
    toolName: string,
    toolInput: Record<string, unknown>,
  ): Promise<PermissionResult> => {
    const sessionKey = deps.sessionKey;
    console.log(
      `[gate] canUseTool fired: name=${JSON.stringify(toolName)} inputType=${typeof toolInput} keys=${
        toolInput && typeof toolInput === "object" ? Object.keys(toolInput).join(",") : "-"
      }`,
    );

    if (deps.approvals.isAlwaysAllowed(sessionKey, toolName, toolInput)) {
      console.log(`[gate] ${toolName} already always-allowed for this thread`);
      return { behavior: "allow", updatedInput: toolInput };
    }

    const { request, decision } = deps.approvals.request({
      sessionKey,
      toolName,
      toolInput,
    });

    const blocks =
      toolName === "AskUserQuestion"
        ? userQuestionBlocks(request, deps.notifyUserId)
        : approvalBlocks(request, deps.notifyUserId);

    console.log(`[gate] awaiting Slack approval for ${toolName} (id=${request.id})`);
    await deps.postApproval(blocks);
    const { decision: resolvedDecision, userAnswer, answers, timedOut } = await decision;
    console.log(`[gate] ${toolName} -> ${resolvedDecision}${timedOut ? " (timeout)" : ""}`);

    if (resolvedDecision === "deny") {
      // A timeout is not a denial — say so, or Claude reads a plain "no one
      // answered" as an active rejection. For a timed-out question, tell it to
      // stop waiting and continue rather than re-asking into the void.
      const message = !timedOut
        ? "The operator denied this action in Slack."
        : toolName === "AskUserQuestion"
          ? "No answer was given in Slack within the time limit. Do not re-ask; proceed with a sensible default or continue in plain text."
          : "No response in Slack within the time limit; treating as not approved.";
      return { behavior: "deny", message };
    }

    // For AskUserQuestion, pass the selected options back to Claude as the tool
    // answer so it knows what the user chose. Multi-question calls arrive with a
    // complete answers map; single-question (incl. free-text) with one label.
    if (toolName === "AskUserQuestion") {
      if (answers && Object.keys(answers).length > 0) {
        return { behavior: "allow", updatedInput: { ...toolInput, answers } };
      }
      if (userAnswer) {
        const input = toolInput as { questions?: { question: string }[] };
        const map: Record<string, string> = {};
        if (input.questions?.length) {
          map[input.questions[0].question] = userAnswer;
        }
        return { behavior: "allow", updatedInput: { ...toolInput, answers: map } };
      }
    }

    return { behavior: "allow", updatedInput: toolInput };
  };

  let interrupted = false;
  let compacted = false;
  const artifacts = new Set<string>();
  console.log(`[turn] permissionMode=${deps.permissionMode ?? "default"} resume=${input.resumeSessionId ?? "new"}`);
  const response = query({
    prompt: input.prompt,
    options: {
      cwd: deps.cwd,
      // Load the same user/project settings the CLI uses — this is what makes
      // third-party inference (Bedrock/Vertex/Mantle) work without any config
      // here, and what makes the resumed session the same one on disk.
      settingSources: ["user", "project", "local"],
      permissionMode: deps.permissionMode ?? "default",
      ...(deps.model ? { model: deps.model } : {}),
      // CSM_SURFACE tags this session as Slack-driven so the session-lock hook
      // (running inside every session via user settings) can tell it apart from
      // a desktop/terminal driver. See docs/session-locks.md.
      env: { ...agentEnv(deps.operatorEnvKeys), CSM_SURFACE: "slack" },
      ...(input.resumeSessionId ? { resume: input.resumeSessionId } : {}),
      canUseTool,
    },
  });

  // Register this turn as the live Slack driver of the session, so a desktop
  // session on the same id sees us and its hook blocks. Belt-and-suspenders to
  // the settings.json hook: this fires even if the SDK doesn't run lifecycle
  // hooks for a programmatic query. Keyed on our own pid, released below.
  if (sessionId) {
    // A desktop claim is whole-session (held while a tab is merely open), so
    // presence alone would cry clobber over an idle tab. Only a turn actually
    // in flight on the transcript is a real clobber risk — take turns freely.
    const other = conflict(sessionId, "slack");
    if (other && midTurn(deps.cwd, sessionId)) {
      console.warn(
        `[lock] session ${sessionId} is mid-turn on "${other.surface}" (pid ${other.pid}) — transcript clobber risk`,
      );
    }
    acquire(sessionId, { surface: "slack", pid: process.pid, cwd: deps.cwd });
  }

  deps.onQuery?.({
    close: () => {
      interrupted = true;
      response.close();
    },
  });

  // A live "working" indicator for the whole turn. Slack's assistant
  // setStatus("is thinking…") only renders in the Assistant pane, not in a
  // normal channel/DM thread, so during inference gaps (notably the long pause
  // before the final message) a normal thread shows nothing — you can't tell
  // "thinking" from "waiting for you". This in-stream task card is the portable
  // signal: in_progress = working, complete = your turn.
  // ponytail: one persistent card; if the extra spinner next to an in-progress
  // tool card bugs you, toggle it off on tool start / back on at tool_result.
  const STATUS_ID = "csm:status";
  const startedAt = Date.now();
  let outTokens = 0;
  let phase = "thinking";
  const fmtDur = (ms: number) => {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  };
  const fmtTok = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);
  const status = (state: "in_progress" | "complete") =>
    timeline
      .task({
        id: STATUS_ID,
        title:
          `${state === "complete" ? "done" : phase} · ` +
          `${fmtDur(Date.now() - startedAt)} · ${fmtTok(outTokens)} tok`,
        status: state,
      })
      .catch(() => {});

  // Tick the elapsed time during silent inference gaps so a normal thread shows
  // the turn is alive (Slack's assistant setStatus only renders in the
  // Assistant pane). 4s is well under any rate concern (Timeline paces at 120ms)
  // and coarse enough not to compete with streamed content.
  let ticker: ReturnType<typeof setInterval> | undefined;
  try {
    await status("in_progress");
    ticker = setInterval(() => void status("in_progress"), 4000);
    for await (const message of response) {
    // Capture the session id as early as it's available.
    if (message.type === "system" && message.subtype === "init") {
      sessionId = message.session_id;
      // A brand-new session's id isn't known until now; claim it here too.
      acquire(sessionId, { surface: "slack", pid: process.pid, cwd: deps.cwd });
    }

    if (message.type === "assistant") {
      outTokens += message.message.usage?.output_tokens ?? 0;
      for (const block of message.message.content) {
        if (block.type === "text") {
          phase = "responding";
          finalText += block.text;
          await timeline.text(block.text);
        } else if (block.type === "tool_use") {
          phase = `running ${block.name}`;
          void status("in_progress");
          // Images the agent writes are invisible in a text transcript, so
          // collect them for upload. Only images: uploading every touched file
          // would leak source content into Slack unnecessarily.
          const path = (block.input as { file_path?: unknown })?.file_path;
          if (
            typeof path === "string" &&
            /\.(png|jpe?g|gif|webp|svg)$/i.test(path) &&
            ["Write", "Edit", "NotebookEdit"].includes(block.name)
          ) {
            artifacts.add(path);
          }
          const card = taskCard(block.name, block.input);
          taskCards.set(block.id, card);
          await timeline.task({ id: block.id, ...card, status: "in_progress" });
        }
      }
    }

    if (message.type === "user") {
      // Tool results arrive as user messages; flip the matching card.
      const content = message.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          const card = block.type === "tool_result"
            ? taskCards.get(block.tool_use_id)
            : undefined;
          if (block.type === "tool_result" && card) {
            await timeline.task({
              id: block.tool_use_id,
              ...card,
              status: block.is_error ? "error" : "complete",
            });
            phase = "thinking";
            void status("in_progress");
          }
        }
      }
    }

      if (message.type === "result") {
        sessionId = message.session_id;
      }

      // Background tasks: sub-agents, workflows, monitors, and shell tasks
      // launched by the agent. Mirror them as timeline task cards so the Slack
      // thread has the same insight as the Claude desktop "Background tasks"
      // panel (see: https://github.com/bachajon/claude-slack-mirror/issues/7).
      if (message.type === "system") {
        const sys = message as { subtype: string; [key: string]: unknown };

        if (sys.subtype === "task_started") {
          const m = sys as {
            subtype: "task_started";
            task_id: string;
            description: string;
            subagent_type?: string;
            task_type?: string;
            workflow_name?: string;
            skip_transcript?: boolean;
          };
          // skip_transcript marks housekeeping/ambient tasks the SDK says to
          // hide from the inline transcript (they may still appear in a panel).
          if (!m.skip_transcript) {
            const card = bgTaskCard(m);
            bgTasks.set(m.task_id, card);
            phase = `waiting on ${card.title}`;
            void status("in_progress");
            await timeline.task({ id: m.task_id, ...card, status: "in_progress" });
          }
        } else if (sys.subtype === "task_progress") {
          const m = sys as {
            subtype: "task_progress";
            task_id: string;
            description: string;
            summary?: string;
          };
          const card = bgTasks.get(m.task_id);
          if (card) {
            const detail = m.summary ?? m.description;
            const updated = detail ? { ...card, details: truncateDetail(detail) } : card;
            bgTasks.set(m.task_id, updated);
            await timeline.task({ id: m.task_id, ...updated, status: "in_progress" });
          }
        } else if (sys.subtype === "task_notification") {
          const m = sys as {
            subtype: "task_notification";
            task_id: string;
            status: "completed" | "failed" | "stopped";
            summary: string;
          };
          const card = bgTasks.get(m.task_id);
          if (card) {
            const taskStatus = m.status === "completed" ? "complete" : "error";
            const updated = m.summary ? { ...card, details: truncateDetail(m.summary) } : card;
            await timeline.task({ id: m.task_id, ...updated, status: taskStatus });
            bgTasks.delete(m.task_id);
            if (bgTasks.size === 0) phase = "thinking";
            void status("in_progress");
          }
        } else if (sys.subtype === "background_tasks_changed") {
          const m = sys as {
            subtype: "background_tasks_changed";
            tasks: { task_id: string; task_type: string; description: string }[];
          };
          if (m.tasks.length > 0) {
            const n = m.tasks.length;
            phase = `${n} bg task${n !== 1 ? "s" : ""} running`;
            void status("in_progress");
          } else if (bgTasks.size === 0) {
            // Level signal confirms no background tasks remain.
            phase = "thinking";
            void status("in_progress");
          }
        }
      }
    }
  } catch (error) {
    // close() tears down the stream mid-iteration; that surfaces as an error
    // here and is expected, not a failure worth propagating.
    if (!interrupted) throw error;
  } finally {
    // Resolve the working indicator before app.ts closes the stream — a card
    // left in_progress would spin forever on the finalized message.
    if (ticker) clearInterval(ticker);
    await status("complete");
    // Release our claim so a desktop/terminal can drive the session between
    // Slack turns. Scoped to the turn on purpose (per-turn interlock).
    if (sessionId) release(sessionId, { surface: "slack", pid: process.pid });
  }

  return { sessionId, finalText, interrupted, compacted, artifacts: [...artifacts] };
}
