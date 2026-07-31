import { randomUUID } from "node:crypto";

/**
 * Three-way decision, mirroring Claude Code's own permission model.
 * `allow-always` is remembered for the rest of the session.
 */
export type ApprovalDecision = "allow-once" | "allow-always" | "deny";

export interface ApprovalRequest {
  id: string;
  /** Opaque key scoping "always allow" memory — here, the Claude session id. */
  sessionKey: string;
  toolName: string;
  toolInput: unknown;
  createdAt: number;
}

interface PendingEntry {
  request: ApprovalRequest;
  settle: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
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

  isAlwaysAllowed(sessionKey: string, toolName: string): boolean {
    return this.#alwaysAllowed.get(sessionKey)?.has(toolName) ?? false;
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
  }): { request: ApprovalRequest; decision: Promise<ApprovalDecision> } {
    const request: ApprovalRequest = {
      id: randomUUID(),
      sessionKey: input.sessionKey,
      toolName: input.toolName,
      toolInput: input.toolInput,
      createdAt: Date.now(),
    };

    const decision = new Promise<ApprovalDecision>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(request.id);
        resolvePromise("deny");
      }, this.#timeoutMs);
      // Don't hold the event loop open purely for a pending approval.
      timer.unref?.();

      this.#pending.set(request.id, {
        request,
        timer,
        settle: (value) => {
          clearTimeout(timer);
          this.#pending.delete(request.id);
          resolvePromise(value);
        },
      });
    });

    return { request, decision };
  }

  /** Returns false if the id is unknown (already resolved, or expired). */
  resolve(id: string, decision: ApprovalDecision): ApprovalRequest | null {
    const entry = this.#pending.get(id);
    if (!entry) return null;

    if (decision === "allow-always") {
      let allowed = this.#alwaysAllowed.get(entry.request.sessionKey);
      if (!allowed) {
        allowed = new Set();
        this.#alwaysAllowed.set(entry.request.sessionKey, allowed);
      }
      allowed.add(entry.request.toolName);
    }

    entry.settle(decision);
    return entry.request;
  }

  get(id: string): ApprovalRequest | undefined {
    return this.#pending.get(id)?.request;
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
