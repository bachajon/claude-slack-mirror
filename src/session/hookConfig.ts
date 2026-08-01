/**
 * Pure helpers for installing/validating the session-lock hook in a Claude Code
 * settings.json. No filesystem access — the hook binary (src/hook.ts) does the
 * I/O and calls these, so the merge/validate logic stays unit-testable.
 *
 * See docs/session-locks.md.
 */

export interface HookEntry {
  type: "command";
  command: string;
}
export interface HookMatcher {
  matcher?: string;
  hooks: HookEntry[];
}
export type HooksConfig = Record<string, HookMatcher[]>;
export interface Settings {
  hooks?: HooksConfig;
  [key: string]: unknown;
}

export type LockMode = "block" | "warn";

/** Our hook binary is always `<repo>/dist/hook.js`; that substring marks a
 *  command as one we own, so install/uninstall are idempotent and never touch
 *  another tool's hooks. */
export const HOOK_MARKER = "dist/hook.js";

export function isOurCommand(command: string): boolean {
  return command.includes(HOOK_MARKER);
}

/** True if a matcher entry is one of ours (any of its commands is ours). */
function isOurMatcher(m: HookMatcher): boolean {
  return Array.isArray(m.hooks) && m.hooks.some((h) => isOurCommand(h.command ?? ""));
}

/**
 * The four hook entries we manage. `check` (UserPromptSubmit/PreToolUse) is the
 * only one that reads CSM_LOCK_MODE, so warn mode is baked into that command;
 * Claude Code runs hook commands through a shell, so the `VAR=x cmd` prefix works.
 */
export function buildBlock(hookPath: string, mode: LockMode = "block"): HooksConfig {
  const node = `node ${hookPath}`;
  const check = mode === "warn" ? `CSM_LOCK_MODE=warn ${node} check` : `${node} check`;
  return {
    SessionStart: [{ hooks: [{ type: "command", command: `${node} start` }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: `${node} stop` }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: check }] }],
    PreToolUse: [
      { matcher: "Edit|Write|NotebookEdit", hooks: [{ type: "command", command: check }] },
    ],
  };
}

/**
 * Merge our hook block into settings, replacing any prior entries of ours and
 * preserving everyone else's. Returns a new object; does not mutate `settings`.
 */
export function mergeHooks(settings: Settings, hookPath: string, mode: LockMode = "block"): Settings {
  const next: Settings = { ...settings };
  const hooks: HooksConfig = { ...(settings.hooks ?? {}) };
  const block = buildBlock(hookPath, mode);
  for (const [event, ours] of Object.entries(block)) {
    const existing = (hooks[event] ?? []).filter((m) => !isOurMatcher(m));
    hooks[event] = [...existing, ...ours];
  }
  next.hooks = hooks;
  return next;
}

/** Remove only our hook entries; drop emptied event arrays and an empty block. */
export function removeHooks(settings: Settings): Settings {
  const next: Settings = { ...settings };
  if (!settings.hooks) return next;
  const hooks: HooksConfig = {};
  for (const [event, matchers] of Object.entries(settings.hooks)) {
    const kept = matchers.filter((m) => !isOurMatcher(m));
    if (kept.length > 0) hooks[event] = kept;
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Structural validation of what's in settings (no fs — the caller adds
 * binary-exists / runs checks). Confirms each event has exactly one of our
 * entries, pointing at this hookPath, with the expected subcommand and matcher.
 */
export function validate(settings: Settings, hookPath: string): Check[] {
  const checks: Check[] = [];
  const hooks = settings.hooks ?? {};
  const want: Array<{ event: string; sub: string; matcher?: string }> = [
    { event: "SessionStart", sub: "start" },
    { event: "SessionEnd", sub: "stop" },
    { event: "UserPromptSubmit", sub: "check" },
    { event: "PreToolUse", sub: "check", matcher: "Edit|Write|NotebookEdit" },
  ];
  for (const w of want) {
    const ours = (hooks[w.event] ?? []).filter(isOurMatcher);
    if (ours.length === 0) {
      checks.push({ name: w.event, ok: false, detail: "no session-lock hook installed" });
      continue;
    }
    if (ours.length > 1) {
      checks.push({ name: w.event, ok: false, detail: `${ours.length} duplicate entries` });
      continue;
    }
    const m = ours[0]!;
    const cmd = m.hooks[0]?.command ?? "";
    if (!cmd.includes(hookPath)) {
      checks.push({ name: w.event, ok: false, detail: `points at a different path: ${cmd}` });
      continue;
    }
    if (!new RegExp(`\\b${w.sub}\\b`).test(cmd)) {
      checks.push({ name: w.event, ok: false, detail: `wrong subcommand (want "${w.sub}"): ${cmd}` });
      continue;
    }
    if (w.matcher && m.matcher !== w.matcher) {
      checks.push({ name: w.event, ok: false, detail: `matcher is "${m.matcher ?? ""}", want "${w.matcher}"` });
      continue;
    }
    checks.push({ name: w.event, ok: true, detail: cmd });
  }
  return checks;
}
