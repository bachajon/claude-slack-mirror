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
