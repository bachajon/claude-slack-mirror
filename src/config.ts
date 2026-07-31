import { homedir } from "node:os";
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";

export interface Config {
  slackBotToken: string;
  slackAppToken: string;
  /**
   * Keys the operator explicitly set in .env. Any CLAUDE_ or ANTHROPIC_
   * variable NOT in this list is ambient (inherited from whatever launched
   * us) and is stripped before spawning the agent. See `agentEnv()` in
   * session/runner.ts.
   */
  operatorEnvKeys: Set<string>;
  /**
   * Working directory the agent runs in. This is load-bearing: the Agent SDK
   * resolves sessions from `~/.claude/projects/<encoded-cwd>/`, so a mismatch
   * here silently yields a fresh session instead of resuming an existing one.
   */
  cwd: string;
  approvalTimeoutMs: number;
  stateDir: string;
  /**
   * Slack user IDs permitted to drive the agent. Empty means "deny everyone"
   * — this gates shell access to the host, so it fails closed rather than
   * defaulting to the whole workspace.
   */
  allowedUsers: Set<string>;
  /**
   * Loopback port for the control endpoint the `attach-slack` skill calls to
   * create a mirror thread from the CLI side. Bound to 127.0.0.1 only.
   */
  controlPort: number;
  /**
   * Slack user whose DM new attach threads are created in. Optional when
   * exactly one user is allowed (that user is used); required to disambiguate
   * when more than one is.
   */
  attachUser?: string;
}

function required(name: string): string {
  const value = clean(process.env[name]);
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. See .env.example.`,
    );
  }
  return value;
}

/**
 * Strip surrounding quotes and whitespace. Copy-pasting tokens out of the
 * Slack UI into a .env commonly brings quotes along, which would otherwise
 * surface as an opaque `invalid_auth` from Slack.
 */
function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim().replace(/^["'](.*)["']$/s, "$1").trim();
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  return p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

function expectPrefix(name: string, value: string, prefix: string): string {
  if (!value.startsWith(prefix)) {
    throw new Error(
      `${name} should start with "${prefix}" but starts with "${value.slice(0, 5)}…". ` +
        `Check for stray quotes, or that you copied the right token.`,
    );
  }
  return value;
}

/** Parse just the keys out of a .env file (values are loaded by Node itself). */
export function readEnvFileKeys(path: string): Set<string> {
  const keys = new Set<string>();
  if (!existsSync(path)) return keys;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match) keys.add(match[1]!);
  }
  return keys;
}

export function loadConfig(operatorEnvKeys = new Set<string>()): Config {
  const cwd = expandHome(clean(process.env.AGENTLINE_CWD) ?? process.cwd());
  if (!existsSync(cwd)) {
    throw new Error(`AGENTLINE_CWD does not exist: ${cwd}`);
  }

  return {
    operatorEnvKeys,
    slackBotToken: expectPrefix(
      "SLACK_BOT_TOKEN",
      required("SLACK_BOT_TOKEN"),
      "xoxb-",
    ),
    slackAppToken: expectPrefix(
      "SLACK_APP_TOKEN",
      required("SLACK_APP_TOKEN"),
      "xapp-",
    ),
    cwd,
    approvalTimeoutMs: Number(
      clean(process.env.AGENTLINE_APPROVAL_TIMEOUT_MS) ?? 300_000,
    ),
    stateDir: expandHome(clean(process.env.AGENTLINE_STATE_DIR) ?? "~/.agentline"),
    allowedUsers: parseUserList(clean(process.env.AGENTLINE_ALLOWED_USERS)),
    controlPort: Number(clean(process.env.AGENTLINE_CONTROL_PORT) ?? 4319),
    attachUser: clean(process.env.AGENTLINE_ATTACH_USER)?.toUpperCase(),
  };
}

/** Comma/space separated Slack user IDs; tolerates `<@U123>` and `@U123`. */
function parseUserList(value: string | undefined): Set<string> {
  const users = new Set<string>();
  if (!value) return users;
  for (const raw of value.split(/[,\s]+/)) {
    const id = raw.trim().replace(/^<@/, "").replace(/>$/, "").replace(/^@/, "");
    if (id) users.add(id.toUpperCase());
  }
  return users;
}
