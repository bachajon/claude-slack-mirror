---
name: attach-slack
description: Mirror the current Claude Code session into a Slack thread via the running claude-slack-mirror bot, replaying recent history. Use when the user says "attach this to slack", "mirror this session", "send this to slack", or "watch this in slack". Creates the thread from the CLI side (not the Slack UI) so every thread maps to a real session.
---

# Attach this session to Slack

Creates a Slack thread (a DM to the operator) that mirrors the **current**
Claude session, replays the last ~50 messages into it, and binds it so replies
in that thread drive this session. The `claude-slack-mirror` bot must be running.

## How to attach

Run the helper from the repo (it reads `CLAUDE_CODE_SESSION_ID` and the cwd
automatically):

```bash
node /Users/you/claude-slack-mirror/scripts/attach.mjs
```

Then tell the user the thread link it prints.

### Options
- Deeper replay: `--messages 100` (default 50, configurable).
- A different session: `--session <uuid>` (defaults to the current one).
- Relocate an already-attached session to a new thread: `--force`.

## If it fails

- **"Could not reach claude-slack-mirror …"** — the bot isn't running. Start it:
  `cd /Users/you/claude-slack-mirror && npm start` (or the launchd service
  if one is installed).
- **"already attached to a thread"** — that session is already mirrored
  somewhere (the safeguard: one live thread per session). Either `unmirror` in
  that existing thread, or re-run with `--force` to move it here.
- **"Set CSM_ATTACH_USER …"** — more than one user is in
  `CSM_ALLOWED_USERS`; set `CSM_ATTACH_USER` in the bot's `.env` to
  the Slack user id whose DM the thread should open in.

## Notes

- The thread is **two-way**: messages the user sends there run as live turns in
  this session and write its transcript. Warn them not to type in it while this
  same session is also active in the CLI/desktop — two writers can corrupt the
  transcript.
- Attach is deliberately CLI-only. There is no Slack command to attach; that
  prevents spawning Slack threads that map to nothing.
