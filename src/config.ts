import { homedir } from "node:os";
import { resolve } from "node:path";

export interface Config {
  slackBotToken: string;
  slackAppToken: string;
  /**
   * Working directory the agent runs in. This is load-bearing: the Agent SDK
   * resolves sessions from `~/.claude/projects/<encoded-cwd>/`, so a mismatch
   * here silently yields a fresh session instead of resuming an existing one.
   */
  cwd: string;
  approvalTimeoutMs: number;
  stateDir: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. See .env.example.`,
    );
  }
  return value;
}

function expandHome(p: string): string {
  return p.startsWith("~") ? resolve(homedir(), p.slice(1).replace(/^\//, "")) : resolve(p);
}

export function loadConfig(): Config {
  return {
    slackBotToken: required("SLACK_BOT_TOKEN"),
    slackAppToken: required("SLACK_APP_TOKEN"),
    cwd: expandHome(process.env.AGENTLINE_CWD ?? process.cwd()),
    approvalTimeoutMs: Number(process.env.AGENTLINE_APPROVAL_TIMEOUT_MS ?? 300_000),
    stateDir: expandHome(process.env.AGENTLINE_STATE_DIR ?? "~/.agentline"),
  };
}
