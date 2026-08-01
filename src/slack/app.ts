import bolt from "@slack/bolt";
import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { createServer, type Server } from "node:http";
import { readFile, readdir, stat, mkdtemp, writeFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir, homedir } from "node:os";
import type { Config } from "../config.js";
import { ApprovalRegistry } from "../approval/registry.js";
import { SessionStore } from "../session/store.js";
import { SessionMirror, midTurn } from "../session/mirror.js";
import { renderMessages } from "../session/backfill.js";
import { chunkText } from "./limits.js";
import { runTurn } from "../session/runner.js";
import { conflict } from "../session/lock.js";
import { Timeline } from "./timeline.js";
import { decodeApprovalValue, APPROVAL_VALUE_PREFIX } from "./encoding.js";
import {
  APPROVAL_ACTION_ID,
  resolvedApprovalBlocks,
  taskCard,
  userQuestionBlocks,
} from "./blocks.js";
import { handleCommand, type ThreadOverrides, type CommandResult } from "./commands.js";

const { App, LogLevel } = bolt;

const DEBUG = process.env.CSM_DEBUG === "1";

/** Guards against a turn that generates a directory full of images. */
const MAX_UPLOADS = 5;
/** Quiet time before a mirrored stream is closed (no end-of-turn marker). */
const MIRROR_IDLE_MS = 30_000;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export interface AttachRequest {
  sessionId: string;
  cwd?: string;
  messages?: number;
  force?: boolean;
}

export interface AttachResult {
  ok: boolean;
  error?: string;
  url?: string;
  threadTs?: string;
}

export interface SlackMirrorApp {
  app: InstanceType<typeof App>;
  /** Report messages that arrived while the service was down. */
  catchUp: () => Promise<void>;
  /** Restart transcript tails that were active before shutdown. */
  resumeMirrors: () => Promise<void>;
  /** Start the loopback control endpoint the `attach-slack` skill calls. */
  startControl: () => void;
  /**
   * Stop cleanly: refuse new turns, abort in-flight ones, deny anything
   * waiting on a human, and close the Slack connection. Without this a
   * restart leaves approvals pending forever and streams half-open, so the
   * thread shows a turn that never finishes.
   */
  shutdown: () => Promise<void>;
}

/** The fields of a Slack file object we actually read. */
interface SlackFile {
  id: string;
  name?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
}

/**
 * Download a message's attachments to a fresh temp dir so the agent can Read
 * them (its Read tool handles images and text alike). Slack files sit behind
 * url_private and need the bot token; without the `files:read` scope Slack
 * serves an HTML sign-in page instead of the bytes, which we detect as a scope
 * error rather than writing junk to disk.
 */
async function downloadAttachments(
  files: SlackFile[],
  token: string,
): Promise<{ dir: string; paths: string[]; skipped: string[]; scopeError: boolean }> {
  const dir = await mkdtemp(join(tmpdir(), "csm-attach-"));
  const paths: string[] = [];
  const skipped: string[] = [];
  let scopeError = false;
  for (const f of files.slice(0, MAX_UPLOADS)) {
    const label = f.name ?? f.id;
    if (f.size && f.size > MAX_UPLOAD_BYTES) {
      skipped.push(`${label} (too large)`);
      continue;
    }
    const url = f.url_private_download ?? f.url_private;
    if (!url) {
      skipped.push(label);
      continue;
    }
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      // A bot missing files:read gets a 200 HTML sign-in page, not the file.
      if (!res.ok || res.headers.get("content-type")?.includes("text/html")) {
        scopeError = true;
        skipped.push(label);
        continue;
      }
      const safe = basename(label).replace(/[^\w.-]/g, "_") || f.id;
      const path = join(dir, safe);
      await writeFile(path, Buffer.from(await res.arrayBuffer()));
      paths.push(path);
    } catch {
      skipped.push(label);
    }
  }
  return { dir, paths, skipped, scopeError };
}

export function createApp(config: Config): SlackMirrorApp {
  const app = new App({
    token: config.slackBotToken,
    appToken: config.slackAppToken,
    socketMode: true,
    logLevel: DEBUG ? LogLevel.DEBUG : LogLevel.INFO,
  });

  // Log every inbound event before routing, so "nothing happened" can be
  // distinguished from "Slack delivered nothing".
  app.use(async ({ body, next }) => {
    const b = body as { type?: string; event?: { type?: string; channel_type?: string } };
    // eslint-disable-next-line no-console
    console.log(
      `[in] type=${b.type ?? "?"} event=${b.event?.type ?? "-"} channel_type=${
        b.event?.channel_type ?? "-"
      }`,
    );
    await next();
  });

  const approvals = new ApprovalRegistry(config.approvalTimeoutMs);
  const sessions = new SessionStore(config.stateDir);

  /** In-flight turns, so a later message can abort one. */
  const activeTurns = new Map<string, { close: () => void }>();
  let shuttingDown = false;
  /** Only nag about the upload scope once per process. */
  let warnedMissingUploadScope = false;
  /** Same, for the download (files:read) scope. */
  let warnedMissingDownloadScope = false;

  /** Live transcript tails, keyed by thread. */
  const mirrors = new Map<string, SessionMirror>();
  /**
   * Per-mirror graceful finalize: complete any card still rendering before the
   * Slack stream is abandoned, so a teardown (bot restart, unmirror, re-attach)
   * doesn't strand a spinning "thinking"/tool card on a message the next
   * process can no longer touch. mirror.stop() alone only kills the poll timer.
   */
  const mirrorTeardowns = new Map<string, () => Promise<void>>();

  /**
   * Upload a local image file to a Slack thread. Shared by the runner (agent
   * artifacts from Slack-driven turns) and the mirror (agent artifacts and
   * user-sent images from desktop-driven turns).
   */
  async function uploadArtifactToSlack(
    path: string,
    channel: string,
    threadTs: string,
  ): Promise<void> {
    try {
      const fileStats = await stat(path);
      if (fileStats.size > MAX_UPLOAD_BYTES) {
        console.log(`[upload] skipping ${path} (${fileStats.size} bytes)`);
        return;
      }
      await app.client.files.uploadV2({
        channel_id: channel,
        thread_ts: threadTs,
        file: await readFile(path),
        filename: basename(path),
        initial_comment: `\`${path}\``,
      });
      console.log(`[upload] ${path}`);
    } catch (error) {
      const slackError = (error as { data?: { error?: string } })?.data?.error;
      console.log(`[upload] failed for ${path}: ${slackError ?? (error as Error).message}`);
      if (slackError === "missing_scope" && !warnedMissingUploadScope) {
        warnedMissingUploadScope = true;
        await app.client.chat
          .postMessage({
            channel,
            thread_ts: threadTs,
            text:
              `The agent produced \`${basename(path)}\`, but I can't upload files ` +
              "without the `files:write` scope. Add it in the app manifest and " +
              "reinstall to see images here.",
          })
          .catch(() => {});
      }
    }
  }

  /** Start (or restart) a transcript tail for one thread. */
  function beginMirror(
    channel: string,
    threadTs: string,
    sessionId: string,
    sessionCwd: string,
  ): void {
    const key = SessionStore.key(channel, threadTs);
    void mirrorTeardowns.get(key)?.(); // finalize a prior mirror's open cards first

    // Mirrored turns drive a Timeline, exactly like turns we run ourselves.
    // Posting discrete messages instead would flatten every tool call to a
    // line of italic text, so the same work rendered differently depending on
    // which surface started it.
    let timeline: Timeline | undefined;
    const cards = new Map<string, { title: string; details?: string }>();
    const inFlight = new Set<string>(); // tool ids still in_progress, for teardown finalize
    /** tool_use id -> local file path, for image writes that need uploading after the result. */
    const pendingArtifacts = new Map<string, string>();
    let idle: NodeJS.Timeout | undefined;

    const closeTimeline = async (): Promise<void> => {
      if (idle) clearTimeout(idle);
      const open = timeline;
      timeline = undefined;
      cards.clear();
      inFlight.clear();
      await open?.stop().catch(() => {});
    };

    // A stream can't stay open indefinitely, and a turn's end isn't marked in
    // the transcript, so quiet time is what closes it.
    const touch = (): void => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => void closeTimeline(), MIRROR_IDLE_MS);
      idle.unref?.();
    };

    // "Still working" indicator for a session driven elsewhere (usually the
    // desktop app). A file-tailer sees nothing during the other surface's
    // silent inference; midTurn() reads the transcript tail to tell working
    // from idle, and the mirror's poll tick drives a ticking status card.
    // ponytail: elapsed is measured from when the poll first saw the turn
    // (±pollMs), and the initial pre-first-token gap reads idle by design
    // (midTurn keys on the last assistant message). Good enough for "is it
    // alive"; the long pre-final-message gap — the one that looked dead — is
    // covered because the last assistant message is still a tool_use there.
    const DESKTOP_STATUS_ID = "csm:desktop";
    let statusOpen = false;
    let turnStartedAt = 0;
    const fmtDur = (ms: number) => {
      const s = Math.round(ms / 1000);
      return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
    };

    const mirror = new SessionMirror({
      sessionId,
      cwd: sessionCwd,
      // Turns we drive are already streamed live by the timeline; relaying
      // them again from the transcript would duplicate every reply.
      skipOwnTurns: true,
      onTick: async () => {
        // Only when a *different* surface (desktop/terminal) is driving — never
        // for our own Slack turns, which the runner's own status card covers.
        const foreign = conflict(sessionId, "slack");
        if (foreign && midTurn(sessionCwd, sessionId)) {
          if (!statusOpen) {
            turnStartedAt = Date.now();
            statusOpen = true;
          }
          if (!timeline) timeline = new Timeline(app.client, channel, threadTs);
          touch(); // keep the stream open while the other surface works
          await timeline
            .task({
              id: DESKTOP_STATUS_ID,
              title: `🖥️ ${foreign.surface} · thinking · ${fmtDur(Date.now() - turnStartedAt)}`,
              status: "in_progress",
            })
            .catch(() => {});
        } else if (statusOpen) {
          statusOpen = false;
          await timeline
            ?.task({ id: DESKTOP_STATUS_ID, title: "🖥️ desktop · done", status: "complete" })
            .catch(() => {});
        }
      },
      onEntry: async (entry) => {
        try {
          // A user prompt starts a new exchange: close the previous stream so
          // the prompt isn't appended to the middle of the last answer.
          if (entry.role === "user" && (entry.text || entry.images.length > 0)) {
            await closeTimeline();
            if (entry.text) {
              await app.client.chat
                .postMessage({ channel, thread_ts: threadTs, markdown_text: `*You:* ${entry.text}` })
                .catch(() => {});
            }
            // Upload images the desktop user attached to their message.
            for (const img of entry.images.slice(0, MAX_UPLOADS)) {
              const ext = img.mediaType.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
              const tmpPath = join(
                tmpdir(),
                `csm-img-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`,
              );
              await writeFile(tmpPath, Buffer.from(img.data, "base64"));
              await uploadArtifactToSlack(tmpPath, channel, threadTs);
              await rm(tmpPath, { force: true }).catch(() => {});
            }
            return;
          }

          if (!timeline) timeline = new Timeline(app.client, channel, threadTs);
          touch();

          if (entry.text) {
            await timeline.text(entry.text);
          }
          for (const tool of entry.toolUses) {
            const card = taskCard(tool.name, tool.input);
            cards.set(tool.id, card);
            inFlight.add(tool.id);
            await timeline.task({ id: tool.id, ...card, status: "in_progress" });
            // Track tool uses that write image files so we can upload them on success.
            const filePath = (tool.input as { file_path?: unknown })?.file_path;
            if (
              typeof filePath === "string" &&
              /\.(png|jpe?g|gif|webp|svg)$/i.test(filePath) &&
              ["Write", "Edit", "NotebookEdit"].includes(tool.name)
            ) {
              pendingArtifacts.set(tool.id, filePath);
            }
          }
          for (const result of entry.toolResults) {
            const card = cards.get(result.toolUseId);
            if (!card) continue;
            inFlight.delete(result.toolUseId);
            await timeline.task({
              id: result.toolUseId,
              ...card,
              status: result.isError ? "error" : "complete",
            });
            // Upload the image the agent just wrote (if this result succeeded).
            if (!result.isError) {
              const artifactPath = pendingArtifacts.get(result.toolUseId);
              if (artifactPath) {
                pendingArtifacts.delete(result.toolUseId);
                await uploadArtifactToSlack(artifactPath, channel, threadTs);
              }
            } else {
              pendingArtifacts.delete(result.toolUseId);
            }
          }
        } catch (error) {
          console.log(`[mirror] render failed: ${(error as Error).message}`);
          await closeTimeline();
        }
      },
    });
    // Finalize dangling cards before the stream is abandoned, so a teardown
    // never leaves a "thinking"/tool card spinning on an untouchable message.
    const teardown = async (): Promise<void> => {
      mirror.stop();
      if (!timeline) {
        console.log(`[mirror] teardown ${key}: no open stream`);
        return;
      }
      const hadStatus = statusOpen;
      const pending = inFlight.size;
      if (statusOpen) {
        statusOpen = false;
        await timeline
          .task({ id: DESKTOP_STATUS_ID, title: "🖥️ desktop · paused", status: "complete" })
          .catch(() => {});
      }
      for (const id of inFlight) {
        await timeline.task({ id, ...(cards.get(id) ?? { title: "(interrupted)" }), status: "complete" }).catch(() => {});
      }
      await closeTimeline();
      console.log(`[mirror] teardown ${key}: finalized status=${hadStatus} tools=${pending}`);
    };

    mirror.start();
    mirrors.set(key, mirror);
    mirrorTeardowns.set(key, teardown);
    console.log(`[mirror] started for ${sessionId} in ${key}`);
  }

  /** Resume mirrors that were running before the last shutdown. */
  async function resumeMirrors(): Promise<void> {
    for (const { channel, threadTs, binding } of await sessions.all().catch(() => [])) {
      if (!binding.mirrored || !binding.sessionId || !binding.cwd) continue;
      try {
        beginMirror(channel, threadTs, binding.sessionId, binding.cwd);
      } catch (error) {
        console.log(`[mirror] could not resume ${binding.sessionId}: ${(error as Error).message}`);
      }
    }
  }

  /** Slack permalink for a message, or undefined if the call fails. */
  async function permalink(channel: string, ts: string): Promise<string | undefined> {
    try {
      const r = await app.client.chat.getPermalink({ channel, message_ts: ts });
      return r.permalink;
    } catch {
      return undefined;
    }
  }

  /** The Slack user whose DM new attach threads are created in. */
  function attachUserId(): string {
    if (config.attachUser) return config.attachUser;
    if (config.allowedUsers.size === 1) return [...config.allowedUsers][0]!;
    throw new Error(
      "Set CSM_ATTACH_USER to the Slack user id that attach threads should DM " +
        "(more than one user is in CSM_ALLOWED_USERS, so it's ambiguous).",
    );
  }

  /**
   * The permission mode a CLI session was left in, read from its transcript.
   *
   * Claude Code stamps the live mode as a top-level `permissionMode` on
   * `permission-mode` / `user` entries; getSessionMessages only surfaces
   * message bodies and drops it, so scan the raw JSONL and take the last value.
   * bypassPermissions maps to undefined: a remote gate should still gate, and
   * the runner has no dangerouslySkip flag anyway — so it falls back to default.
   *
   * ponytail: snapshot at attach, not a live follow. Toggling the CLI session's
   * mode later won't propagate; re-attach or send `mode <x>` in the thread.
   */
  async function hostPermissionMode(
    sessionId: string,
  ): Promise<ThreadOverrides["permissionMode"]> {
    const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
    let file: string | undefined;
    for (const dir of await readdir(projects).catch(() => [])) {
      const candidate = join(projects, dir, `${sessionId}.jsonl`);
      if (await stat(candidate).then(() => true, () => false)) {
        file = candidate;
        break;
      }
    }
    if (!file) return undefined;

    let mode: string | undefined;
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line.includes('"permissionMode"')) continue;
      try {
        const m = (JSON.parse(line) as { permissionMode?: unknown }).permissionMode;
        if (typeof m === "string") mode = m;
      } catch {
        // Partial/corrupt line — keep the last good mode.
      }
    }
    const SUPPORTED = ["default", "plan", "acceptEdits", "auto", "dontAsk"];
    return SUPPORTED.includes(mode ?? "") ? (mode as ThreadOverrides["permissionMode"]) : undefined;
  }

  /**
   * Create a Slack thread that mirrors a session, replay recent history into
   * it, and bind it so replies drive that session. Called by the control
   * endpoint (the `attach-slack` skill), not from Slack — that keeps every
   * thread mapped to a real session instead of letting the UI spawn empty ones.
   */
  async function attach(req: AttachRequest): Promise<AttachResult> {
    const info = await getSessionInfo(req.sessionId);
    if (!info) return { ok: false, error: `No session ${req.sessionId} found on this machine.` };
    const sessionCwd = info.cwd ?? req.cwd ?? config.cwd;
    const hostMode = await hostPermissionMode(req.sessionId);

    // Safeguard: one live thread per session. Reject unless force relocates it.
    const existing = await sessions.findBySession(req.sessionId);
    if (existing) {
      const url = await permalink(existing.channel, existing.threadTs);
      if (!req.force) {
        return {
          ok: false,
          error:
            `Session ${req.sessionId} is already attached to a thread${url ? ` (${url})` : ""}. ` +
            "Send `unmirror` there, or attach again with force to move it.",
        };
      }
      const oldKey = SessionStore.key(existing.channel, existing.threadTs);
      await mirrorTeardowns.get(oldKey)?.();
      mirrorTeardowns.delete(oldKey);
      mirrors.delete(oldKey);
      await sessions.remove(existing.channel, existing.threadTs);
      console.log(`[attach] relocating ${req.sessionId} from ${oldKey}`);
    }

    const userId = attachUserId();
    const dm = await app.client.conversations.open({ users: userId });
    const channel = dm.channel?.id;
    if (!channel) return { ok: false, error: "Could not open a DM to the operator." };

    const title = info.customTitle ?? info.summary ?? "untitled";
    const modeLine = hostMode ? `:lock: mode: \`${hostMode}\` (inherited from the session)\n` : "";
    const parent = await app.client.chat.postMessage({
      channel,
      markdown_text:
        `:link: *Attached a session to this thread*\n_${title}_\n` +
        `:file_folder: \`${sessionCwd}\`\n\`${req.sessionId}\`\n${modeLine}\n` +
        "New turns appear here live. This thread is *two-way*: messages you " +
        "send here run as live turns in this session and write its transcript.",
    });
    const threadTs = parent.ts;
    if (!threadTs) return { ok: false, error: "Slack did not return a thread timestamp." };

    // Match the mode the CLI session was left in, so an AUTO session isn't
    // silently downgraded to default (gate-everything) when driven from Slack.
    // A `mode` command in the thread still overrides this afterward.
    if (hostMode) {
      const key = SessionStore.key(channel, threadTs);
      overrides.set(key, { ...(overrides.get(key) ?? {}), permissionMode: hostMode });
    }

    // One-time replay of recent history, chunked to fit Slack.
    const replay = await renderMessages({
      sessionId: req.sessionId,
      cwd: sessionCwd,
      limit: req.messages ?? 50,
    }).catch(() => null);
    if (replay) {
      for (const chunk of chunkText(replay)) {
        await app.client.chat
          .postMessage({ channel, thread_ts: threadTs, markdown_text: chunk })
          .catch(() => {});
      }
    }

    await sessions.set(channel, threadTs, req.sessionId, sessionCwd);
    await sessions.setMirrored(channel, threadTs, true);
    // Mark the parent seen so it isn't reported as a missed message on restart.
    await sessions.markSeen(channel, threadTs, threadTs).catch(() => {});
    beginMirror(channel, threadTs, req.sessionId, sessionCwd);

    return { ok: true, url: await permalink(channel, threadTs), threadTs };
  }

  /** Loopback control server; started by startControl(), closed on shutdown. */
  let control: Server | undefined;

  function startControl(): void {
    control = createServer((httpReq, res) => {
      const reply = (code: number, body: AttachResult | { ok: false; error: string }): void => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (httpReq.method !== "POST" || httpReq.url !== "/attach") {
        reply(404, { ok: false, error: "POST /attach only" });
        return;
      }
      let raw = "";
      httpReq.on("data", (c) => {
        raw += c;
        if (raw.length > 1_000_000) httpReq.destroy();
      });
      httpReq.on("end", () => {
        let body: AttachRequest;
        try {
          body = JSON.parse(raw || "{}") as AttachRequest;
        } catch {
          reply(400, { ok: false, error: "invalid JSON body" });
          return;
        }
        if (!body.sessionId) {
          reply(400, { ok: false, error: "sessionId is required" });
          return;
        }
        attach(body)
          .then((r) => reply(r.ok ? 200 : 409, r))
          .catch((e) => reply(500, { ok: false, error: (e as Error).message }));
      });
    });
    // Loopback only: the endpoint creates Slack threads and binds sessions, so
    // it must not be reachable off-box. A local process is already trusted —
    // it's the same trust boundary as running the CLI.
    control.listen(config.controlPort, "127.0.0.1", () => {
      console.log(`[control] listening on 127.0.0.1:${config.controlPort} (POST /attach)`);
    });
  }

  /** Threads currently blocked on a human decision. */
  const pendingApprovalThreads = new Set<string>();

  /**
   * The Slack message showing each thread's live approval card, so a typed
   * answer to an AskUserQuestion can update it in place instead of leaving
   * dead buttons behind.
   */
  const approvalCards = new Map<string, { channel: string; ts: string }>();

  /** Per-thread model / permission-mode overrides set via commands. */
  const overrides = new Map<string, ThreadOverrides>();

  /** Words that mean "stop", checked before the turn lock is taken. */
  const STOP_PATTERN = /^\s*(stop|interrupt|cancel|abort|halt)\s*!*\s*$/i;

  // Serialize turns per thread so a rapid second message can't race the first
  // into the same session (Claude's transcript is single-writer).
  const threadLocks = new Map<string, Promise<unknown>>();

  async function withThreadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prior = threadLocks.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(fn);
    threadLocks.set(key, next);
    try {
      return await next;
    } finally {
      if (threadLocks.get(key) === next) threadLocks.delete(key);
    }
  }

  // A user message in the app's Messages tab (DM) is one agent turn.
  app.event("message", async ({ event, client }) => {
    // Only handle plain user DMs; ignore edits, bot echoes, joins, etc.
    if (event.channel_type !== "im") {
      console.log(`[skip] channel_type=${event.channel_type} (want "im")`);
      return;
    }
    // Let file uploads through — they arrive as the file_share subtype — but
    // still skip every other subtype (edits, joins, bot echoes).
    const subtype = (event as { subtype?: string }).subtype;
    if (subtype && subtype !== "file_share") {
      console.log(`[skip] subtype=${subtype}`);
      return;
    }
    const e = event as {
      channel: string;
      user?: string;
      text?: string;
      ts: string;
      thread_ts?: string;
      bot_id?: string;
      files?: SlackFile[];
    };
    const files = Array.isArray(e.files) ? e.files : [];
    if (e.bot_id || (!e.text && files.length === 0)) {
      console.log(
        `[skip] bot_id=${e.bot_id ?? "-"} hasText=${Boolean(e.text)} files=${files.length}`,
      );
      return;
    }

    if (shuttingDown) {
      console.log("[skip] shutting down; refusing new turn");
      return;
    }

    // Driving the agent means running commands on the host, so this fails
    // closed: an unlisted sender (or an empty allowlist) is refused.
    if (!e.user || !config.allowedUsers.has(e.user.toUpperCase())) {
      console.log(`[deny] unauthorized sender: ${e.user ?? "unknown"}`);
      await client.chat.postMessage({
        channel: e.channel,
        thread_ts: e.thread_ts ?? e.ts,
        text:
          "Not authorized to use this agent. Add your Slack user ID to " +
          "`CSM_ALLOWED_USERS` and restart.",
      });
      return;
    }

    // Slack agent DMs thread off the first message; fall back to its ts.
    const threadTs = e.thread_ts ?? e.ts;
    const lockKey = SessionStore.key(e.channel, threadTs);

    // Mark before routing, so commands and interrupts advance the marker too.
    // Otherwise `help`/`sessions`/`stop` leave it behind and those messages get
    // re-reported as missed on the next restart.
    await sessions.markSeen(e.channel, threadTs, e.ts).catch(() => {});

    // Interrupt is handled BEFORE the turn lock. A running turn holds that
    // lock for its whole duration, so a queued "stop" would only be read
    // after the thing it was meant to stop had already finished.
    if (STOP_PATTERN.test(e.text ?? "")) {
      const active = activeTurns.get(lockKey);
      console.log(`[stop] requested; active=${Boolean(active)}`);
      if (active) {
        active.close();
        approvals.denyAll(lockKey);
        await client.chat.postMessage({
          channel: e.channel,
          thread_ts: threadTs,
          text: ":octagonal_sign: Stopped. The agent was interrupted mid-turn.",
        });
      } else {
        await client.chat.postMessage({
          channel: e.channel,
          thread_ts: threadTs,
          text: "Nothing is running in this thread right now.",
        });
      }
      return;
    }

    // A pending AskUserQuestion has no free-text button in Slack, so its
    // implicit "Other" option can only be answered by typing here. This must
    // run BEFORE the turn lock: the turn that asked still holds that lock,
    // blocked inside canUseTool, so a queued message would never be read.
    const pendingQuestion = approvals.pendingQuestion(lockKey);
    const pendingQuestionCount =
      (pendingQuestion?.toolInput as { questions?: unknown[] } | undefined)?.questions?.length ?? 0;
    // Free text can only answer a single-question call — it can't say which of
    // several questions it targets. Multi-question calls must use the buttons.
    if (pendingQuestion && pendingQuestionCount > 1 && files.length === 0 && e.text?.trim()) {
      await client.chat.postMessage({
        channel: e.channel,
        thread_ts: threadTs,
        text: "This has multiple questions — tap an option button on each to answer.",
      });
      return;
    }
    if (pendingQuestion && pendingQuestionCount === 1 && files.length === 0 && e.text?.trim()) {
      const answer = e.text.trim();
      const request = approvals.resolve(pendingQuestion.id, "allow-once", answer);
      if (request) {
        console.log(`[answer] free-text -> ${pendingQuestion.id}`);
        const card = approvalCards.get(lockKey);
        if (card) {
          await client.chat
            .update({
              channel: card.channel,
              ts: card.ts,
              text: "Answered",
              blocks: resolvedApprovalBlocks(request, "allow-once", e.user, answer) as never,
            })
            .catch(() => {});
        }
        return;
      }
      // resolve() raced the timeout — fall through and treat as a normal turn.
    }

    // Text commands (help/sessions/mirror/model/mode/project) are answered directly
    // and never reach the agent.
    const threadOverrides = overrides.get(lockKey) ?? {};
    overrides.set(lockKey, threadOverrides);
    // A message carrying files is always a turn (with the attachments), never a
    // command — else a caption like "help" would swallow the upload.
    const command =
      files.length > 0
        ? null
        : await handleCommand(e.text ?? "", {
            cwd: config.cwd,
            overrides: threadOverrides,
            currentSessionId: async () => (await sessions.get(e.channel, threadTs))?.sessionId,
            stopMirror: () => {
              const existing = mirrors.get(lockKey);
              if (!existing) return false;
              void mirrorTeardowns.get(lockKey)?.();
              mirrorTeardowns.delete(lockKey);
              mirrors.delete(lockKey);
              void sessions.setMirrored(e.channel, threadTs, false);
              console.log(`[mirror] stopped for ${lockKey}`);
              return true;
            },
          }).catch(
            (error): CommandResult => ({ text: `Command failed: ${(error as Error).message}` }),
          );

    if (command?.text) {
      console.log(`[cmd] ${(e.text ?? "").split(/\s+/)[0]}`);
      await client.chat.postMessage({
        channel: e.channel,
        thread_ts: threadTs,
        text: command.text,
      });
      return;
    }

    // Some commands are instructions to Claude Code itself and have to run as
    // a turn; substitute the prompt and fall through.
    let prompt = command?.prompt ?? e.text ?? "";

    // Pull down any attachments and point the agent at their local paths.
    let attachmentDir: string | undefined;
    if (files.length > 0) {
      const dl = await downloadAttachments(files, config.slackBotToken);
      attachmentDir = dl.dir;
      if (dl.scopeError && !warnedMissingDownloadScope) {
        warnedMissingDownloadScope = true;
        await client.chat
          .postMessage({
            channel: e.channel,
            thread_ts: threadTs,
            text:
              "I can't download your attachment(s) without the `files:read` scope. " +
              "Add it in the app manifest and reinstall to send me files.",
          })
          .catch(() => {});
      }
      if (dl.paths.length > 0) {
        const list = dl.paths.map((p) => `- ${p}`).join("\n");
        prompt =
          `${e.text?.trim() || "Take a look at the attached file(s)."}\n\n` +
          `[The user attached ${dl.paths.length} file(s). Read them from these local paths:]\n${list}`;
      } else {
        // Nothing usable arrived; don't run an empty turn. The scope case was
        // already reported above.
        if (!dl.scopeError) {
          await client.chat
            .postMessage({
              channel: e.channel,
              thread_ts: threadTs,
              text: `I couldn't read the attachment(s): ${dl.skipped.join(", ") || "unknown error"}.`,
            })
            .catch(() => {});
        }
        await rm(dl.dir, { recursive: true, force: true }).catch(() => {});
        return;
      }
    }

    console.log(`[turn] channel=${e.channel} ts=${e.ts} thread=${e.thread_ts ?? "-"}`);

    await withThreadLock(lockKey, async () => {
      await client.assistant.threads
        .setStatus({ channel_id: e.channel, thread_ts: threadTs, status: "is thinking…" })
        .catch(() => {}); // Assistant-pane only; a no-op/error in a plain thread must not abort the turn

      const timeline = new Timeline(client, e.channel, threadTs);
      const binding = await sessions.get(e.channel, threadTs);
      const resumeSessionId = binding?.sessionId;
      // An adopted session may live in another project; run turns where it lives.
      const turnCwd = binding?.cwd || threadOverrides.cwd || config.cwd;

      // Interlock: two drivers clobber the shared transcript only when both are
      // mid-turn at once. So we defer *only* while the other surface (desktop)
      // is actively mid-turn; when it's idle (last assistant message reached
      // end_turn) we just take the next turn. The desktop resumes the same
      // session and picks up our turns when the human returns — no eviction,
      // nothing killed. See docs/session-locks.md.
      if (resumeSessionId) {
        const other = conflict(resumeSessionId, "slack");
        if (other && midTurn(turnCwd, resumeSessionId)) {
          await client.chat.postMessage({
            channel: e.channel,
            thread_ts: threadTs,
            text: e.user
              ? `<@${e.user}> ⏳ ${other.surface} is mid-turn on this session — send again once it's idle and I'll drive it.`
              : `⏳ ${other.surface} is mid-turn on this session — send again once it's idle and I'll drive it.`,
          });
          await client.assistant.threads
            .setStatus({ channel_id: e.channel, thread_ts: threadTs, status: "" })
            .catch(() => {});
          console.log(`[lock] deferring: ${other.surface} pid ${other.pid} mid-turn on ${resumeSessionId}`);
          return;
        }
      }

      const postApproval = async (blocks: Parameters<typeof timeline.blocks>[0]) => {
        pendingApprovalThreads.add(lockKey);
        // Per Slack docs, interactive blocks belong on chat.stopStream, not
        // mid-append. Close the timeline with the approval card, then a fresh
        // timeline opens on the next append after the decision resolves.
        if (timeline.isOpen) {
          // stopStream attaches the card to this same message; grab its ts
          // before stop() clears it, so a typed answer can update the card.
          const cardTs = timeline.ts;
          await timeline.stop({ blocks });
          if (cardTs) approvalCards.set(lockKey, { channel: e.channel, ts: cardTs });
        } else {
          const posted = await client.chat.postMessage({
            channel: e.channel,
            thread_ts: threadTs,
            text: e.user ? `<@${e.user}> approval required` : "Approval required",
            blocks: blocks as never,
          });
          if (posted.ts) approvalCards.set(lockKey, { channel: e.channel, ts: posted.ts });
        }
      };

      try {
        const result = await runTurn(
          {
            cwd: turnCwd,
            operatorEnvKeys: config.operatorEnvKeys,
            approvals,
            sessionKey: lockKey,
            notifyUserId: e.user,
            onQuery: (handle) => activeTurns.set(lockKey, handle),
            model: threadOverrides.model,
            permissionMode: threadOverrides.permissionMode,
            postApproval,
          },
          timeline,
          { prompt, resumeSessionId },
        );

        const isNewSession = Boolean(result.sessionId) && !resumeSessionId;
        if (result.sessionId) {
          await sessions.set(e.channel, threadTs, result.sessionId, turnCwd);
        }

        // On the first turn of a thread, surface the exact resume command.
        // Sessions are keyed by working directory, so `claude --resume <id>`
        // only finds this transcript when run from the agent's cwd — running
        // it from anywhere else reports "No conversation found".
        const footer = isNewSession
          ? `\n\n_Resume locally:_ \`cd ${turnCwd} && claude --resume ${result.sessionId}\``
          : undefined;

        // Upload any images the agent produced. They're the one artifact a
        // text transcript can't convey, and the reason afk-code special-cases
        // images too.
        for (const path of result.artifacts.slice(0, MAX_UPLOADS)) {
          await uploadArtifactToSlack(path, e.channel, threadTs);
        }

        const closing = result.interrupted
          ? { markdown: "_Interrupted._" }
          : result.compacted
          ? { markdown: "_Conversation compacted — earlier turns summarized to free up context._" }
          : footer
            ? { markdown: footer }
            : result.finalText
              ? undefined
              : { markdown: "_(done)_" };
        await timeline.stop(closing);
      } catch (error) {
        approvals.denyAll(lockKey);
        await timeline.stop({
          markdown: `:warning: Error: ${(error as Error).message}`,
        });
      } finally {
        activeTurns.delete(lockKey);
        pendingApprovalThreads.delete(lockKey);
        approvalCards.delete(lockKey);
        if (attachmentDir) await rm(attachmentDir, { recursive: true, force: true }).catch(() => {});
        await client.assistant.threads
          .setStatus({ channel_id: e.channel, thread_ts: threadTs, status: "" })
          .catch(() => {});
      }
    });
  });

  /**
   * `/csm <subcommand>`.
   *
   * Slash command payloads carry `channel_id` but no `thread_ts`, so a slash
   * command cannot address a particular thread. Commands that are inherently
   * thread-scoped (mirror, model, mode, project) therefore stay message-only, and this
   * says so rather than silently applying them somewhere unexpected.
   * `stop` is accepted because "stop everything in this conversation" is
   * unambiguous enough to be useful in a hurry.
   */
  app.command("/csm", async ({ command, ack, respond }) => {
    await ack();

    if (!config.allowedUsers.has(command.user_id.toUpperCase())) {
      await respond({ response_type: "ephemeral", text: "You are not authorized to use this agent." });
      return;
    }

    const text = command.text.trim();
    const verb = text.split(/\s+/)[0]?.toLowerCase() ?? "";

    if (verb === "stop") {
      const inChannel = [...activeTurns.entries()].filter(([key]) =>
        key.startsWith(`${command.channel_id}:`),
      );
      for (const [key, handle] of inChannel) {
        handle.close();
        approvals.denyAll(key);
      }
      await respond({
        response_type: "ephemeral",
        text: inChannel.length
          ? `Stopped ${inChannel.length} running turn(s) in this conversation.`
          : "Nothing is running here right now.",
      });
      return;
    }

    if (verb === "" || verb === "help") {
      await respond({
        response_type: "ephemeral",
        text:
          "*claude-slack-mirror*\n" +
          "`/csm sessions` — list recent sessions\n" +
          "`/csm stop` — stop anything running in this conversation\n\n" +
          "Thread-scoped commands must be sent as a *message inside the thread*, " +
          "because Slack doesn't tell a slash command which thread it was run in:\n" +
          "`unmirror` · `model <name>` · `mode <default|plan|acceptEdits>` · `project <path>` · `stop`\n\n" +
          "Attach a session from the CLI with the `attach-slack` skill.\n" +
          "Anything else you type in a thread is sent to the agent as a prompt.",
      });
      return;
    }

    if (verb === "sessions") {
      const result = await handleCommand("sessions", {
        cwd: config.cwd,
        overrides: {},
        currentSessionId: async () => undefined,
        stopMirror: () => false,
      }).catch((error) => ({ text: `Failed: ${(error as Error).message}` }));
      await respond({ response_type: "ephemeral", text: result?.text ?? "No sessions." });
      return;
    }

    if (["unmirror", "model", "mode", "project"].includes(verb)) {
      await respond({
        response_type: "ephemeral",
        text:
          `\`${verb}\` applies to one thread, and Slack doesn't include the thread ` +
          "in a slash command. Send it as a message inside the thread instead — " +
          `just type \`${text}\` there.`,
      });
      return;
    }

    await respond({
      response_type: "ephemeral",
      text: `Unknown subcommand \`${verb}\`. Try \`/csm help\`.`,
    });
  });

  // Single handler for all three approval buttons; the decision is in `value`.
  app.action(
    { block_id: new RegExp(`^${APPROVAL_ACTION_ID}:`) },
    async ({ ack, body, action, client, respond }) => {
      await ack();
      const value = (action as { value?: string }).value;
      const payload = decodeApprovalValue(value);
      if (!payload) return; // fail closed on anything malformed

      // Anyone who can see the card can press it, so the approver is checked
      // against the same allowlist as the sender.
      const tapper = (body as { user?: { id?: string } }).user?.id;
      if (!tapper || !config.allowedUsers.has(tapper.toUpperCase())) {
        console.log(`[deny] unauthorized approver: ${tapper ?? "unknown"}`);
        await respond({
          replace_original: false,
          response_type: "ephemeral",
          text: "You are not authorized to approve actions for this agent.",
        });
        return;
      }

      const userId = (body as { user?: { id?: string } }).user?.id;
      const message = body as { message?: { ts?: string }; channel?: { id?: string } };

      // Multi-question AskUserQuestion: one click answers one question. Record
      // it and re-render; only finalize once every question is answered.
      if (typeof payload.questionIndex === "number" && payload.userAnswer !== undefined) {
        const result = approvals.answerQuestion(
          payload.approvalId,
          payload.questionIndex,
          payload.userAnswer,
        );
        if (!result) {
          await respond({
            replace_original: false,
            response_type: "ephemeral",
            text: "That approval already expired or was handled.",
          });
          return;
        }
        if (message.channel?.id && message.message?.ts) {
          const questions =
            (result.request.toolInput as { questions?: { question: string }[] }).questions ?? [];
          const byQuestion: Record<string, string> = {};
          for (const [i, a] of Object.entries(result.indexAnswers)) {
            const q = questions[Number(i)];
            if (q) byQuestion[q.question] = a;
          }
          await client.chat.update({
            channel: message.channel.id,
            ts: message.message.ts,
            text: result.complete ? "Answered" : "Answering…",
            blocks: (result.complete
              ? resolvedApprovalBlocks(result.request, "allow-once", userId, undefined, byQuestion)
              : userQuestionBlocks(result.request, undefined, result.indexAnswers)) as never,
          });
        }
        return;
      }

      const request = approvals.resolve(payload.approvalId, payload.decision, payload.userAnswer);
      if (!request) {
        // Already resolved or expired — leave a note, don't reopen the gate.
        await respond({
          replace_original: false,
          response_type: "ephemeral",
          text: "That approval already expired or was handled.",
        });
        return;
      }

      if (message.channel?.id && message.message?.ts) {
        await client.chat.update({
          channel: message.channel.id,
          ts: message.message.ts,
          text: `Approval ${payload.decision}`,
          blocks: resolvedApprovalBlocks(request, payload.decision, userId, payload.userAnswer) as never,
        });
      }
    },
  );

  // Suppress unused-import lint for the prefix re-export (used by tooling/tests).
  void APPROVAL_VALUE_PREFIX;

  /**
   * Report messages that arrived while the service was down.
   *
   * Slack documents no delivery guarantee for a disconnected Socket Mode app,
   * so rather than trusting that events were queued we reconcile against the
   * conversation history for every thread we know about.
   *
   * Missed messages are reported, never executed. Silently running
   * instructions queued at an unknown earlier time — with shell access, after
   * the state of the repo may have changed — is not a safe default; the user
   * can resend if they still want it.
   */
  /** True when the thread had an approval outstanding, for a clearer notice. */
  function approvalsPendingFor(key: string): boolean {
    return pendingApprovalThreads.has(key);
  }

  async function catchUp(): Promise<void> {
    const threads = await sessions.all().catch(() => []);
    if (threads.length === 0) return;

    for (const { channel, threadTs, binding } of threads) {
      if (!binding.lastSeenTs) continue;
      try {
        const history = await app.client.conversations.replies({
          channel,
          ts: threadTs,
          oldest: binding.lastSeenTs,
          inclusive: false,
          limit: 50,
        });

        const since = Number(binding.lastSeenTs);
        const missed = (history.messages ?? []).filter((m) => {
          const msg = m as { bot_id?: string; subtype?: string; ts?: string; user?: string };
          if (msg.bot_id || msg.subtype || !msg.ts) return false;
          // `conversations.replies` returns the thread parent regardless of the
          // `oldest` filter, so exclude it explicitly rather than trusting the
          // server-side window.
          if (msg.ts === threadTs) return false;
          if (!(Number(msg.ts) > since)) return false;
          // Only count messages from someone allowed to drive the agent.
          return Boolean(msg.user && config.allowedUsers.has(msg.user.toUpperCase()));
        });
        if (missed.length === 0) continue;

        console.log(`[catchup] ${missed.length} missed message(s) in ${channel}:${threadTs}`);
        const preview = missed
          .slice(-3)
          .map((m) => `> ${String((m as { text?: string }).text ?? "").slice(0, 120)}`)
          .join("\n");
        await app.client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text:
            `:arrows_counterclockwise: I was offline and missed ${missed.length} message(s) here:\n` +
            `${preview}\n\n` +
            "They were *not* run — resend anything you still want done.",
        });
        // Don't re-report the same gap on the next restart. markSeen is
        // monotonic, so this can never walk the marker backwards.
        const newest = missed
          .map((m) => (m as { ts?: string }).ts)
          .filter((ts): ts is string => Boolean(ts))
          .reduce((a, b) => (Number(b) > Number(a) ? b : a));
        await sessions.markSeen(channel, threadTs, newest);
      } catch (error) {
        console.log(`[catchup] failed for ${channel}:${threadTs}: ${(error as Error).message}`);
      }
    }
  }

  async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] aborting ${activeTurns.size} in-flight turn(s)`);

    for (const [key, handle] of activeTurns) {
      try {
        handle.close();
      } catch {
        // A turn that already ended is fine; keep tearing the rest down.
      }
      // Release anything blocked on a human decision, failing closed.
      approvals.denyAll(key);

      // Say so in the thread. Otherwise the only trace is the agent's own
      // "Tool permission request failed: AbortError: Stream closed", which
      // reads like a bug rather than a restart.
      const index = key.indexOf(":");
      const channel = key.slice(0, index);
      const threadTs = key.slice(index + 1);
      await app.client.chat
        .postMessage({
          channel,
          thread_ts: threadTs,
          text:
            ":recycle: Restarting — this turn was interrupted" +
            (approvalsPendingFor(key) ? " while waiting for your approval" : "") +
            ". Resend when I'm back.",
        })
        .catch(() => {});
    }
    activeTurns.clear();

    // Finalize open mirror streams (complete dangling cards) before exit, so a
    // restart doesn't strand a spinning card on an abandoned message.
    await Promise.all([...mirrorTeardowns.values()].map((t) => t().catch(() => {})));
    mirrorTeardowns.clear();
    mirrors.clear();

    control?.close();
    await app.stop().catch(() => {});
    console.log("[shutdown] complete");
  }

  return { app, shutdown, catchUp, resumeMirrors, startControl };
}
