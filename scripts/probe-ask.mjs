// Local repro: what does canUseTool actually receive for AskUserQuestion?
import { query } from "@anthropic-ai/claude-agent-sdk";

const response = query({
  prompt:
    "Use the AskUserQuestion tool to ask me to pick between three fruits (apple, banana, cherry). Ask exactly one question with three options. Do nothing else.",
  options: {
    cwd: process.cwd(),
    settingSources: ["user", "project", "local"],
    permissionMode: "default",
    canUseTool: async (toolName, toolInput) => {
      console.log("=== canUseTool ===");
      console.log("toolName:", JSON.stringify(toolName));
      console.log("typeof toolInput:", typeof toolInput);
      console.log("toolInput.questions typeof:", typeof toolInput?.questions);
      console.log("Array.isArray(questions):", Array.isArray(toolInput?.questions));
      console.log("raw toolInput:", JSON.stringify(toolInput).slice(0, 400));
      return { behavior: "deny", message: "probe done" };
    },
  },
});

for await (const m of response) {
  if (m.type === "assistant") {
    for (const b of m.message.content) {
      if (b.type === "tool_use") console.log("TOOL_USE:", b.name, JSON.stringify(b.input).slice(0, 300));
      if (b.type === "text") console.log("TEXT:", b.text.slice(0, 200));
    }
  }
  if (m.type === "system" && m.subtype === "init") {
    console.log("INIT tools:", (m.tools || []).join(","));
  }
  if (m.type === "result") { console.log("RESULT subtype:", m.subtype); break; }
}
console.log("done");
