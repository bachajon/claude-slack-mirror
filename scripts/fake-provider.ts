#!/usr/bin/env node
/**
 * Minimal Anthropic-compatible endpoint, for verifying the backend-agnostic
 * claim without any real provider credentials.
 *
 * Implements just enough of the Messages API — SSE streaming and
 * count_tokens — for `claude -p` (and therefore claude-slack-mirror) to complete a
 * text-only turn against it. Every reply contains FAKE-PROVIDER-OK plus the
 * model the client asked for, so a successful round trip is unambiguous.
 *
 *   npx tsx scripts/fake-provider.ts [port]     # default 8399
 *
 * Then point the stack at it:
 *   ANTHROPIC_BASE_URL=http://localhost:8399 ANTHROPIC_AUTH_TOKEN=fake claude -p "hi"
 *
 * This is a plumbing test, not a model: it ignores the prompt and cannot use
 * tools. Real Anthropic-compatible endpoints (LiteLLM or another gateway,
 * z.ai, Moonshot, DeepSeek, …) slot into the same two variables.
 */
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8399);

function sse(events: [string, unknown][]): string {
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);
    console.log(`[fake-provider] ${req.method} ${url.pathname}`);

    if (url.pathname.endsWith("/count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 42 }));
      return;
    }

    if (url.pathname.includes("/v1/messages")) {
      let model = "unknown-model";
      let stream = false;
      try {
        const parsed = JSON.parse(body || "{}");
        model = parsed.model ?? model;
        stream = Boolean(parsed.stream);
      } catch {
        // an unparseable body still gets a well-formed reply
      }

      const text = `FAKE-PROVIDER-OK (model requested: ${model})`;
      const id = `msg_fake_${Date.now()}`;

      if (stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.end(
          sse([
            ["message_start", {
              type: "message_start",
              message: {
                id, type: "message", role: "assistant", content: [],
                model, stop_reason: null, stop_sequence: null,
                usage: { input_tokens: 42, output_tokens: 0 },
              },
            }],
            ["content_block_start", {
              type: "content_block_start", index: 0,
              content_block: { type: "text", text: "" },
            }],
            ["content_block_delta", {
              type: "content_block_delta", index: 0,
              delta: { type: "text_delta", text },
            }],
            ["content_block_stop", { type: "content_block_stop", index: 0 }],
            ["message_delta", {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 12 },
            }],
            ["message_stop", { type: "message_stop" }],
          ]),
        );
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id, type: "message", role: "assistant", model,
          content: [{ type: "text", text }],
          stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 42, output_tokens: 12 },
        }));
      }
      return;
    }

    // Anything else the CLI probes: succeed blandly rather than 404.
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});

server.listen(port, () => {
  console.log(`[fake-provider] listening on http://localhost:${port}`);
});
