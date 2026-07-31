#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { createApp } from "./slack/app.js";

async function main(): Promise<void> {
  const config = loadConfig();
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
