/**
 * A fake `vibe-acp` for tests: a minimal ACP v1 agent over stdio. The scenario and the record file
 * come from the wrapper script (the adapter gives the child a scoped environment, so a variable set
 * on the test process never reaches it). It records the argv, cwd and environment it received.
 *
 * Scenarios: answer (default), signed-out (session/new fails with -32000), allowance (session/prompt
 * fails with a quota-shaped error), slow (streams, then waits for session/cancel), permission (asks
 * for permission before answering and echoes the outcome it got).
 */
import { appendFileSync, readFileSync } from "node:fs";

const scenario = process.env.VIBE_FAKE_SCENARIO_FILE ? readFileSync(process.env.VIBE_FAKE_SCENARIO_FILE, "utf8").trim() : "answer";
if (process.env.VIBE_FAKE_RECORD_FILE) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VIBE_FAKE_")));
  appendFileSync(process.env.VIBE_FAKE_RECORD_FILE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env }) + "\n");
}

const write = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\n");
const update = (sessionUpdate: string, text: string) =>
  write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "vibe-1", update: { sessionUpdate, content: { type: "text", text } } } });
let promptId: unknown;
let permissionOutcome = "";
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let index: number;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const frame = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (frame.method === "initialize") write({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    else if (frame.method === "session/new") {
      if (scenario === "signed-out") write({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "Authentication required: sk-nevershow" } });
      else write({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "vibe-1" } });
    } else if (frame.method === "session/prompt") {
      promptId = frame.id;
      if (scenario === "allowance") {
        write({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "Usage limit reached for your Vibe plan (429)" } });
      } else if (scenario === "slow") {
        update("agent_message_chunk", "working on it");
      } else if (scenario === "permission") {
        write({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "vibe-1", toolCall: { toolCallId: "t1" }, options: [{ optionId: "allow", kind: "allow_once" }] } });
      } else {
        update("agent_thought_chunk", "thinking about tests");
        update("agent_message_chunk", "vibe says hello: " + String(frame.params.prompt[0].text).slice(-40));
        write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      }
    } else if (frame.method === "session/cancel") {
      if (process.env.VIBE_FAKE_RECORD_FILE) appendFileSync(process.env.VIBE_FAKE_RECORD_FILE, JSON.stringify({ cancelled: frame.params.sessionId }) + "\n");
      write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    } else if (frame.id === "perm-1") {
      permissionOutcome = frame.result?.outcome?.outcome ?? "none";
      update("agent_message_chunk", "permission outcome " + permissionOutcome);
      write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
