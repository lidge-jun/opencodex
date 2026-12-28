/**
 * An ACP agent for tests. It runs as a real child process, follows the script in ACP_AGENT_SCRIPT and
 * calls client tools with the MCP SDK client over the HTTP server it was given in session/new.
 * Everything it receives is appended to ACP_AGENT_LOG.
 */
import { appendFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentScript, AgentStep } from "./driver";

const script = JSON.parse(process.env.ACP_AGENT_SCRIPT ?? "{}") as AgentScript;
const log = (entry: Record<string, unknown>): void => {
  appendFileSync(process.env.ACP_AGENT_LOG!, JSON.stringify({ pid: process.pid, agent: script.name, ...entry }) + "\n");
};
const write = (frame: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
};
const update = (sessionUpdate: string, text: string): void =>
  write({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate, content: { type: "text", text } } } });
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

let mcp: Client | undefined;
let prompts = 0;
let current: { id: unknown; prompt: string; cancelled: boolean; abort: AbortController } | undefined;

async function connect(servers: { url: string; headers: { name: string; value: string }[] }[]): Promise<void> {
  const server = servers[0];
  if (!server) return;
  mcp = new Client({ name: "fixture-agent", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])) },
  }));
  log({ tools: (await mcp.listTools()).tools.map(tool => tool.name) });
}

async function call(step: { tool: string; args?: Record<string, unknown>; delayMs?: number; giveUpMs?: number }, abort: AbortSignal): Promise<void> {
  if (step.delayMs) await sleep(step.delayMs);
  const signal = step.giveUpMs ? AbortSignal.any([abort, AbortSignal.timeout(step.giveUpMs)]) : abort;
  try {
    const result = await mcp!.callTool({ name: step.tool, arguments: step.args ?? {} }, undefined, { signal, timeout: 180_000 });
    const text = (result.content as { text?: string }[]).map(part => part.text ?? "[image]").join("");
    log({ result: { tool: step.tool, args: step.args ?? {}, text, isError: result.isError === true } });
    if (!result.isError) update("agent_message_chunk", "<" + step.tool + ":" + text + ">");
  } catch (error) {
    log({ callFailed: String(error) });
  }
}

async function run(turn: NonNullable<typeof current>, steps: readonly AgentStep[]): Promise<void> {
  for (const step of steps) {
    if (turn.cancelled) return;
    if ("text" in step) update("agent_message_chunk", step.text);
    else if ("think" in step) update("agent_thought_chunk", step.think);
    else if ("waitMs" in step) await sleep(step.waitMs);
    else if ("calls" in step) await Promise.all(step.calls.map(entry => call(entry, turn.abort.signal)));
    else if ("startCall" in step) void call(step.startCall, turn.abort.signal);
    else if ("flood" in step) update("agent_message_chunk", "x".repeat(step.flood));
    else if ("request" in step) write({ id: "agent-1", method: step.request, params: { options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] } });
    else if ("refuse" in step) {
      if (step.whenPromptHas && !turn.prompt.includes(step.whenPromptHas)) continue;
      write({ id: turn.id, error: { code: -32603, message: "RESOURCE_EXHAUSTED" } });
      current = undefined;
      if (step.lateText) {
        await sleep(20);
        update("agent_message_chunk", step.lateText);
      }
      return;
    }
  }
  if (turn.cancelled && script.onCancel !== "after_calls") return;
  write({ id: turn.id, result: { stopReason: turn.cancelled ? "cancelled" : "end_turn" } });
  current = undefined;
}

async function handle(frame: { id?: unknown; method?: string; params?: any; result?: unknown; error?: unknown }): Promise<void> {
  log(frame.method ? { method: frame.method } : { reply: frame.result ?? frame.error });
  if (frame.method === "initialize") {
    write({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (frame.method === "session/new") {
    await connect(frame.params.mcpServers);
    write({ id: frame.id, result: { sessionId: "s1" } });
  } else if (frame.method === "session/prompt") {
    const prompt = frame.params.prompt.map((block: { text?: string }) => block.text ?? "").join("");
    log({ prompt });
    current = { id: frame.id, prompt, cancelled: false, abort: new AbortController() };
    await run(current, script.prompts[prompts++] ?? [{ text: "again" }]);
  } else if (frame.method === "session/cancel" && current && script.onCancel !== "ignore") {
    const turn = current;
    turn.cancelled = true;
    if (script.onCancel === "after_calls") return;
    turn.abort.abort();
    write({ id: turn.id, result: { stopReason: "cancelled" } });
    current = undefined;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    void handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
