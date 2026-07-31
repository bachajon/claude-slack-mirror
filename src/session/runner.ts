import { query } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { ApprovalRegistry } from "../approval/registry.js";
import { approvalBlocks } from "../slack/blocks.js";
import type { Timeline } from "../slack/timeline.js";

export interface RunnerDeps {
  cwd: string;
  approvals: ApprovalRegistry;
  /** Post an approval card and return once it's visible. */
  postApproval: (blocks: ReturnType<typeof approvalBlocks>) => Promise<void>;
}

export interface RunResult {
  sessionId: string | undefined;
  finalText: string;
}

/**
 * Session-scoped variables that must not leak into the agent we spawn.
 *
 * If agentline is launched from inside another Claude Code session (a terminal
 * running `claude`, an SDK host, a hook), that parent injects auth and routing
 * pointing at its own short-lived, session-scoped endpoint. Inheriting them
 * makes the child agent fail with `ConnectionRefused` against a proxy it can't
 * reach. Strip them and let the agent resolve credentials the normal way.
 *
 * `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` are deliberately NOT
 * stripped — those are the operator's own credentials, set in .env.
 */
const INHERITED_SESSION_VARS = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH",
  "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
];

function agentEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (INHERITED_SESSION_VARS.includes(key)) continue;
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
  // Track task-card ids per tool_use so we can flip them to "complete".
  const taskIds = new Map<string, string>();

  const canUseTool = async (
    toolName: string,
    toolInput: Record<string, unknown>,
  ): Promise<PermissionResult> => {
    const sessionKey = sessionId ?? "pending";

    if (deps.approvals.isAlwaysAllowed(sessionKey, toolName)) {
      return { behavior: "allow", updatedInput: toolInput };
    }

    const { request, decision } = deps.approvals.request({
      sessionKey,
      toolName,
      toolInput,
    });

    await deps.postApproval(approvalBlocks(request));
    const result = await decision;

    if (result === "deny") {
      return {
        behavior: "deny",
        message: "The operator denied this action in Slack.",
      };
    }
    return { behavior: "allow", updatedInput: toolInput };
  };

  const response = query({
    prompt: input.prompt,
    options: {
      cwd: deps.cwd,
      // Load the same user/project settings the CLI uses — this is what makes
      // third-party inference (Bedrock/Vertex/Mantle) work without any config
      // here, and what makes the resumed session the same one on disk.
      settingSources: ["user", "project", "local"],
      permissionMode: "default",
      env: agentEnv(),
      ...(input.resumeSessionId ? { resume: input.resumeSessionId } : {}),
      canUseTool,
    },
  });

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
          taskIds.set(block.id, block.id);
          await timeline.task({
            id: block.id,
            title: block.name,
            status: "in_progress",
          });
        }
      }
    }

    if (message.type === "user") {
      // Tool results arrive as user messages; flip the matching card.
      const content = message.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_result" && taskIds.has(block.tool_use_id)) {
            await timeline.task({
              id: block.tool_use_id,
              title: block.tool_use_id,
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

  return { sessionId, finalText };
}
