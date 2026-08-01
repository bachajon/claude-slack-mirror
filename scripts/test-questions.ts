#!/usr/bin/env node
/**
 * Self-check for multi-question AskUserQuestion accumulation. No Slack.
 *   npx tsx scripts/test-questions.ts
 *
 * The invariant that matters: a multi-question call only settles once EVERY
 * question is answered, and settles with the answers keyed by question text.
 */
import assert from "node:assert/strict";

const { ApprovalRegistry } = await import("../src/approval/registry.js");

const reg = new ApprovalRegistry(60_000);
const toolInput = {
  questions: [
    { question: "Respawn trigger?", header: "A", options: [] },
    { question: "Tab state?", header: "B", options: [] },
    { question: "Take-over UX?", header: "C", options: [] },
  ],
};

const { request, decision } = reg.request({
  sessionKey: "T",
  toolName: "AskUserQuestion",
  toolInput,
});

let settled: unknown = null;
void decision.then((r) => (settled = r));

// Answer two of three — must NOT settle yet.
let r = reg.answerQuestion(request.id, 0, "Yes");
assert.ok(r && !r.complete, "one of three answered is not complete");
r = reg.answerQuestion(request.id, 2, "Blank");
assert.ok(r && !r.complete, "two of three answered is not complete");
await Promise.resolve();
assert.equal(settled, null, "promise must not settle before all questions answered");

// Answer the last — now it settles with the full text-keyed map.
r = reg.answerQuestion(request.id, 1, "Resumed");
assert.ok(r && r.complete, "all three answered is complete");
await Promise.resolve();
assert.deepEqual(
  settled,
  {
    decision: "allow-once",
    answers: {
      "Respawn trigger?": "Yes",
      "Tab state?": "Resumed",
      "Take-over UX?": "Blank",
    },
  },
  "settles with answers keyed by question text",
);

// A late click on a resolved request is a no-op (returns null).
assert.equal(reg.answerQuestion(request.id, 0, "late"), null, "resolved request is gone");

console.log("ok: multi-question accumulation");
