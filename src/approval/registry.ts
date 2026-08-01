import { randomUUID } from "node:crypto";

/**
 * Three-way decision, mirroring Claude Code's own permission model.
 * `allow-always` is remembered for the rest of the session.
 */
export type ApprovalDecision = "allow-once" | "allow-always" | "deny";

/**
 * The resolved outcome of an approval request.
 * `userAnswer` carries the option label the user selected for
 * `AskUserQuestion` tool calls so the runner can return it to Claude.
 */
export interface ApprovalResult {
  decision: ApprovalDecision;
  userAnswer?: string;
  /**
   * For multi-question `AskUserQuestion`, the full set of answers keyed by
   * question text, populated only once every question has been answered.
   */
  answers?: Record<string, string>;
  /**
   * True when the request expired unanswered rather than being explicitly
   * denied. Both fail closed, but the distinction lets the caller tell Claude
   * the truth — "no one answered in time" vs "the operator denied this".
   */
  timedOut?: boolean;
}

export interface ApprovalRequest {
  id: string;
  /**
   * Scopes "always allow" memory. Keyed on the Slack thread rather than the
   * session id: the id isn't known until the agent's first init message, so
   * an early approval would otherwise be filed under a placeholder and
   * forgotten.
   */
  sessionKey: string;
  toolName: string;
  toolInput: unknown;
  createdAt: number;
  /**
   * What "always allow" would grant, or null when the call is too broad to
   * remember safely (see `permissionScope`). Null hides the button entirely.
   */
  scope: string | null;
}

/** Shell syntax that lets one approved command smuggle in another. */
const SHELL_METACHARACTERS = /[;&|`$(){}<>]|\n/;

/**
 * What an "always allow" decision should cover.
 *
 * Remembering by tool name alone is far too coarse for `Bash`: approving
 * `git status` once would silently authorize every future shell command in
 * the thread. Instead this narrows to the executable — approving `git status`
 * grants `Bash(git)`, not all of `Bash`.
 *
 * Returns null when the command contains shell metacharacters, because the
 * leading executable stops being a meaningful summary of what runs:
 * `ls; rm -rf /` would otherwise be remembered as a harmless `Bash(ls)`.
 * Those calls stay one-time-approval only.
 */
export function permissionScope(toolName: string, input: unknown): string | null {
  if (toolName !== "Bash") return toolName;

  const command = (input as { command?: unknown } | null)?.command;
  if (typeof command !== "string" || !command.trim()) return null;
  if (SHELL_METACHARACTERS.test(command)) return null;

  // Skip leading VAR=value assignments to find the real executable.
  const tokens = command.trim().split(/\s+/);
  const executable = tokens.find((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
  if (!executable) return null;

  const name = executable.split("/").pop();
  return name ? `Bash(${name})` : null;
}

interface PendingEntry {
  request: ApprovalRequest;
  settle: (result: ApprovalResult) => void;
  timer: NodeJS.Timeout;
  /** Accumulated answers by question index, for multi-question calls. */
  answers: Map<number, string>;
}

/**
 * Channel-agnostic pending-approval state machine.
 *
 * This deliberately knows nothing about Slack. The rendering layer turns a
 * request into whatever UI a platform offers and calls `resolve()` when the
 * human decides. That split is lifted from OpenClaw, which supports ~29
 * platforms without reimplementing the approval flow for each one.
 */
export class ApprovalRegistry {
  readonly #pending = new Map<string, PendingEntry>();
  readonly #alwaysAllowed = new Map<string, Set<string>>();
  readonly #timeoutMs: number;

  constructor(timeoutMs: number) {
    this.#timeoutMs = timeoutMs;
  }

  /** True when this exact scope was previously granted "always allow". */
  isAlwaysAllowed(sessionKey: string, toolName: string, toolInput: unknown): boolean {
    const scope = permissionScope(toolName, toolInput);
    if (scope === null) return false; // never auto-approve unscopeable calls
    return this.#alwaysAllowed.get(sessionKey)?.has(scope) ?? false;
  }

  /**
   * Register a pending approval. The returned promise settles when a human
   * decides, or resolves to `deny` if the timeout elapses first — failing
   * closed rather than hanging the agent forever.
   */
  request(input: {
    sessionKey: string;
    toolName: string;
    toolInput: unknown;
  }): { request: ApprovalRequest; decision: Promise<ApprovalResult> } {
    const request: ApprovalRequest = {
      id: randomUUID(),
      sessionKey: input.sessionKey,
      toolName: input.toolName,
      toolInput: input.toolInput,
      createdAt: Date.now(),
      scope: permissionScope(input.toolName, input.toolInput),
    };

    const decision = new Promise<ApprovalResult>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(request.id);
        resolvePromise({ decision: "deny", timedOut: true });
      }, this.#timeoutMs);
      // Don't hold the event loop open purely for a pending approval.
      timer.unref?.();

      this.#pending.set(request.id, {
        request,
        timer,
        answers: new Map<number, string>(),
        settle: (result) => {
          clearTimeout(timer);
          this.#pending.delete(request.id);
          resolvePromise(result);
        },
      });
    });

    return { request, decision };
  }

  /** Returns false if the id is unknown (already resolved, or expired). */
  resolve(id: string, decision: ApprovalDecision, userAnswer?: string): ApprovalRequest | null {
    const entry = this.#pending.get(id);
    if (!entry) return null;

    // A request with no safe scope can only ever be allowed once, even if a
    // client sends allow-always for it.
    if (decision === "allow-always" && entry.request.scope !== null) {
      let allowed = this.#alwaysAllowed.get(entry.request.sessionKey);
      if (!allowed) {
        allowed = new Set();
        this.#alwaysAllowed.set(entry.request.sessionKey, allowed);
      }
      allowed.add(entry.request.scope);
    }

    entry.settle({ decision, userAnswer });
    return entry.request;
  }

  /**
   * Record one answer of a multi-question `AskUserQuestion`. The tool only
   * unblocks once every question is answered, so this settles the request with
   * the full answers map (keyed by question text) on the final answer and
   * otherwise just accumulates. Returns the answers so far so the caller can
   * re-render the card. Null if the id is unknown (already resolved/expired).
   */
  answerQuestion(
    id: string,
    questionIndex: number,
    answer: string,
  ): { request: ApprovalRequest; indexAnswers: Record<number, string>; complete: boolean } | null {
    const entry = this.#pending.get(id);
    if (!entry) return null;

    entry.answers.set(questionIndex, answer);
    const questions =
      (entry.request.toolInput as { questions?: { question: string }[] }).questions ?? [];
    const complete = questions.length > 0 && questions.every((_, i) => entry.answers.has(i));

    if (complete) {
      const byQuestion: Record<string, string> = {};
      questions.forEach((q, i) => {
        const a = entry.answers.get(i);
        if (a !== undefined) byQuestion[q.question] = a;
      });
      entry.settle({ decision: "allow-once", answers: byQuestion });
    }

    return {
      request: entry.request,
      indexAnswers: Object.fromEntries(entry.answers),
      complete,
    };
  }

  get(id: string): ApprovalRequest | undefined {
    return this.#pending.get(id)?.request;
  }

  /**
   * The pending `AskUserQuestion` for a thread, if the agent is blocked on one.
   * Slack has no free-text button, so the tool's implicit "Other" option can
   * only be answered by typing in the thread; this lets the message handler
   * spot that a typed reply should resolve the question rather than start a
   * new turn. Only one approval is ever pending per thread (turns serialize).
   */
  pendingQuestion(sessionKey: string): ApprovalRequest | undefined {
    for (const entry of this.#pending.values()) {
      if (entry.request.sessionKey === sessionKey && entry.request.toolName === "AskUserQuestion") {
        return entry.request;
      }
    }
    return undefined;
  }

  /** Deny everything outstanding for a session, e.g. on shutdown. */
  denyAll(sessionKey: string): void {
    for (const [id, entry] of this.#pending) {
      if (entry.request.sessionKey === sessionKey) {
        this.resolve(id, "deny");
      }
    }
  }
}
