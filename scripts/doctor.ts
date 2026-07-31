#!/usr/bin/env node
/**
 * Pre-flight diagnostics.
 *
 * Exists because every failure this project hit during development was a
 * configuration problem that surfaced late and confusingly: a missing
 * `im:history` scope showing up as total silence, an unauthenticated agent
 * showing up as a hang, an inherited proxy showing up as ConnectionRefused.
 * Each of those is checkable in seconds up front.
 *
 *   npx tsx scripts/doctor.ts
 */
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { WebClient } from "@slack/web-api";
import { listSessions } from "@anthropic-ai/claude-agent-sdk";

const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) loadEnvFile(envPath);

const REQUIRED_SCOPES = ["assistant:write", "chat:write", "im:history", "im:read", "im:write"];
const OPTIONAL_SCOPES = ["commands", "files:write"];

let failures = 0;
let warnings = 0;

function pass(msg: string): void {
  console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
}
function fail(msg: string, fix?: string): void {
  console.log(`  \x1b[31m✗\x1b[0m ${msg}`);
  if (fix) console.log(`      → ${fix}`);
  failures += 1;
}
function warn(msg: string, fix?: string): void {
  console.log(`  \x1b[33m!\x1b[0m ${msg}`);
  if (fix) console.log(`      → ${fix}`);
  warnings += 1;
}

async function main(): Promise<void> {
  console.log("\nagentline doctor\n");

  // --- config -------------------------------------------------------------
  console.log("Config");
  const botToken = process.env.SLACK_BOT_TOKEN;
  const appToken = process.env.SLACK_APP_TOKEN;

  if (!existsSync(envPath)) warn(".env not found", "cp .env.example .env");
  if (!botToken) fail("SLACK_BOT_TOKEN not set", "OAuth & Permissions → Bot User OAuth Token");
  else if (!botToken.startsWith("xoxb-")) fail("SLACK_BOT_TOKEN should start with xoxb-");
  else pass("SLACK_BOT_TOKEN present");

  if (!appToken) fail("SLACK_APP_TOKEN not set", "Basic Information → App-Level Tokens (connections:write)");
  else if (!appToken.startsWith("xapp-")) fail("SLACK_APP_TOKEN should start with xapp-");
  else pass("SLACK_APP_TOKEN present");

  const allowed = (process.env.AGENTLINE_ALLOWED_USERS ?? "").trim();
  if (!allowed) {
    fail(
      "AGENTLINE_ALLOWED_USERS is empty — every message will be refused",
      "Set it to your Slack member ID (profile → Copy member ID)",
    );
  } else pass(`AGENTLINE_ALLOWED_USERS set (${allowed.split(/[,\s]+/).filter(Boolean).length} user(s))`);

  const cwd = process.env.AGENTLINE_CWD ?? process.cwd();
  if (!existsSync(cwd)) fail(`AGENTLINE_CWD does not exist: ${cwd}`);
  else pass(`AGENTLINE_CWD exists: ${cwd}`);

  // --- agent credentials --------------------------------------------------
  console.log("\nAgent credentials");
  const hasOauth = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN);
  const hasApiKey = Boolean(process.env.ANTHROPIC_API_KEY);
  const hasBedrock = process.env.CLAUDE_CODE_USE_BEDROCK === "1";
  if (hasOauth) pass("CLAUDE_CODE_OAUTH_TOKEN set (subscription)");
  else if (hasApiKey) pass("ANTHROPIC_API_KEY set");
  else if (hasBedrock) pass("CLAUDE_CODE_USE_BEDROCK=1 (third-party backend)");
  else {
    fail(
      "No agent credentials found",
      "An interactive Claude Code login is not always enough — a standalone " +
        "service needs its own. Run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN.",
    );
  }

  // Inherited session config is the cause of ConnectionRefused / silent hangs.
  if (process.env.ANTHROPIC_BASE_URL || process.env.CLAUDECODE) {
    warn(
      "Running inside another Claude Code session (ANTHROPIC_BASE_URL / CLAUDECODE set)",
      "The service scrubs these before spawning the agent, but ad-hoc scripts here may inherit them.",
    );
  }

  // --- slack --------------------------------------------------------------
  console.log("\nSlack");
  if (botToken?.startsWith("xoxb-")) {
    try {
      const client = new WebClient(botToken);
      const auth = (await client.auth.test()) as { ok?: boolean; team?: string; user?: string };
      pass(`authenticated as ${auth.user} in ${auth.team}`);

      // auth.test returns granted scopes in a response header.
      const res = await fetch("https://slack.com/api/auth.test", {
        method: "POST",
        headers: { Authorization: `Bearer ${botToken}` },
      });
      const granted = (res.headers.get("x-oauth-scopes") ?? "").split(",").map((x) => x.trim());
      for (const scope of REQUIRED_SCOPES) {
        if (granted.includes(scope)) pass(`scope ${scope}`);
        else fail(`missing scope ${scope}`, "Update the app manifest, then Reinstall to Workspace");
      }
      for (const scope of OPTIONAL_SCOPES) {
        if (granted.includes(scope)) pass(`scope ${scope}`);
        else {
          const why =
            scope === "commands"
              ? "/agentline will not work"
              : "image artifacts can't be uploaded";
          warn(`no ${scope} scope — ${why}`, "Add it to the manifest and reinstall");
        }
      }
    } catch (error) {
      fail(`Slack auth failed: ${(error as Error).message}`, "Check the token, or reinstall the app");
    }
  }

  // --- session store ------------------------------------------------------
  console.log("\nSession store");
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const projectDir = resolve(homedir(), ".claude/projects", encoded);
  if (existsSync(projectDir)) pass(`transcripts visible: ${projectDir}`);
  else warn(`no transcripts yet for this cwd (${projectDir})`, "Normal on first run");

  try {
    const sessions = await listSessions({ dir: cwd, limit: 5 });
    pass(`SDK can enumerate sessions (${sessions.length} found)`);
  } catch (error) {
    fail(`SDK session listing failed: ${(error as Error).message}`);
  }

  console.log(
    `\n${failures ? `\x1b[31m${failures} failure(s)\x1b[0m` : "\x1b[32mno failures\x1b[0m"}` +
      `${warnings ? `, ${warnings} warning(s)` : ""}\n`,
  );
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("doctor crashed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
