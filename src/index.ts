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
  const { app, shutdown, catchUp, resumeMirrors, startControl } = createApp(config);

  // Containers and supervisors stop with SIGTERM; Ctrl-C sends SIGINT. Both
  // need the same teardown, and a second signal should force the exit rather
  // than hang if teardown itself is stuck.
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (stopping) process.exit(130);
      stopping = true;
      console.log(`\n${signal} received, shutting down…`);
      shutdown()
        .then(() => process.exit(0))
        .catch(() => process.exit(1));
    });
  }

  await app.start();

  // Reconcile after connecting, so any reply we post actually goes out.
  await catchUp().catch((error) => {
    console.error("catch-up failed:", (error as Error).message);
  });

  await resumeMirrors().catch((error) => {
    console.error("resuming mirrors failed:", (error as Error).message);
  });

  startControl();
  // eslint-disable-next-line no-console
  console.log(
    `claude-slack-mirror running (Socket Mode). Agent cwd: ${config.cwd}\n` +
      `Sessions shared with \`claude --resume\` in that directory.`,
  );
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
