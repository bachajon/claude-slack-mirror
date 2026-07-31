#!/usr/bin/env node
// Ask the running claude-slack-mirror process to create a Slack thread mirroring a
// session and replay its recent history. Run from inside the Claude session
// you want to mirror — it reads CLAUDE_CODE_SESSION_ID and the cwd for you.
//
//   node scripts/attach.mjs                 # this session, last 50 messages
//   node scripts/attach.mjs --messages 100  # deeper replay
//   node scripts/attach.mjs --force         # relocate if already attached
//   node scripts/attach.mjs --session <id>  # a specific session id
//
// Talks to the loopback control endpoint (CSM_CONTROL_PORT, default
// 4319). claude-slack-mirror must be running.

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(`--${name}`);

const sessionId = arg("session", process.env.CLAUDE_CODE_SESSION_ID);
if (!sessionId) {
  console.error(
    "No session id. Run this inside a Claude session (so CLAUDE_CODE_SESSION_ID " +
      "is set) or pass --session <id>.",
  );
  process.exit(2);
}

const port = process.env.CSM_CONTROL_PORT || "4319";
const payload = {
  sessionId,
  cwd: arg("cwd", process.env.PWD || process.cwd()),
  messages: Number(arg("messages", "50")),
  force: has("force"),
};

let res;
try {
  res = await fetch(`http://127.0.0.1:${port}/attach`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
} catch (e) {
  console.error(
    `Could not reach claude-slack-mirror on 127.0.0.1:${port} (${e.message}). Is it running?`,
  );
  process.exit(1);
}

const body = await res.json().catch(() => ({}));
if (res.ok && body.ok) {
  console.log(`Attached. Thread: ${body.url ?? "(open your claude-slack-mirror DM)"}`);
} else {
  console.error(`Attach failed: ${body.error ?? res.statusText}`);
  process.exit(1);
}
