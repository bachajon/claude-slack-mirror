#!/usr/bin/env node
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, readEnvFileKeys } from "./config.js";
import { createApp } from "./slack/app.js";

// Load .env from the current working directory if present. Real environment
// variables already set take precedence, so this is safe in deployments that
// inject config directly.
const envPath = resolve(process.cwd(), ".env");
const operatorEnvKeys = readEnvFileKeys(envPath);
if (existsSync(envPath)) {
  loadEnvFile(envPath);
}

async function main(): Promise<void> {
  const config = loadConfig(operatorEnvKeys);
  const app = createApp(config);

  await app.start();
  // eslint-disable-next-line no-console
  console.log(
    `agentline running (Socket Mode). Agent cwd: ${config.cwd}\n` +
      `Sessions shared with \`claude --resume\` in that directory.`,
  );
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
