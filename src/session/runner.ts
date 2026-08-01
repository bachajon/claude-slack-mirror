import { query } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { ApprovalRegistry } from "../approval/registry.js";
import { approvalBlocks, userQuestionBlocks } from "../slack/blocks.js";
import type { Timeline } from "../slack/timeline.js";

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

const MAX_CARD_DETAIL = 120;

/**
 * A short, human-readable line for a tool card: the command for Bash, the
 * path for file tools, the pattern for search. Never a raw id or a JSON dump.
 */
function cardDetail(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const r = input as Record<string, unknown>;

  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = r[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };

  const detail =
    pick("command", "file_path", "path", "pattern", "query", "url", "description") ??
    // Fall back to the first short string field rather than dumping JSON.
    Object.values(r).find(
      (v): v is string => typeof v === "string" && v.length <= MAX_CARD_DETAIL,
    );

  if (!detail) return undefined;
  const oneLine = detail.replace(/\s+/g, " ").trim();
  return oneLine.length <= MAX_CARD_DETAIL
    ? oneLine
    : `${oneLine.slice(0, MAX_CARD_DETAIL - 1)}…`;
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
    const { decision: resolvedDecision, userAnswer } = await decision;
    console.log(`[gate] ${toolName} -> ${resolvedDecision}`);

    if (resolvedDecision === "deny") {
      return {
        behavior: "deny",
        message: "The operator denied this action in Slack.",
      };
    }

    // For AskUserQuestion, pass the selected option back to Claude as the
    // tool answer so it knows what the user chose.
    if (toolName === "AskUserQuestion" && userAnswer) {
      const input = toolInput as { questions?: { question: string }[] };
      const answers: Record<string, string> = {};
      if (input.questions?.length) {
        answers[input.questions[0].question] = userAnswer;
      }
      return { behavior: "allow", updatedInput: { ...toolInput, answers } };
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
      env: agentEnv(deps.operatorEnvKeys),
      ...(input.resumeSessionId ? { resume: input.resumeSessionId } : {}),
      canUseTool,
    },
  });

  deps.onQuery?.({
    close: () => {
      interrupted = true;
      response.close();
    },
  });

  try {
    for await (const message of response) {
    // Capture the session id as early as it's available.
    if (message.type === "system" && message.subtype === "init") {
      sessionId = message.session_id;
    }

    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "text") {
          finalText += block.text;
          await timeline.text(block.text);
        } else if (block.type === "tool_use") {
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
          const card = {
            title: block.name,
            details: cardDetail(block.name, block.input),
          };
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
          }
        }
      }
    }

      if (message.type === "result") {
        sessionId = message.session_id;
      }
    }
  } catch (error) {
    // close() tears down the stream mid-iteration; that surfaces as an error
    // here and is expected, not a failure worth propagating.
    if (!interrupted) throw error;
  }

  return { sessionId, finalText, interrupted, compacted, artifacts: [...artifacts] };
}
