#!/usr/bin/env bun
/** Standalone agy v1 fixture, based on tests/fixtures/agy-acp/fake-agy.ts.
 * Copy beside a private script.json. The proxy need not forward any fixture variables.
 */
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

export type Action = "answer" | "split" | "quota" | "text-quota" | "thought-quota" | "late-quota"
  | "tool" | "late-tool" | "parallel" | "tree" | "transient" | "overload" | "exit";
export interface Script { actions: Action[]; upstream?: string }
export interface RecordLine {
  pid: number;
  account: string;
  kind: "start" | "stdin" | "READY" | "term" | "late" | "cancelled" | "split" | "grandchild";
  argv?: string[];
  cwd?: string;
  names?: string[];
  line?: string;
  child?: number;
}

const dir = import.meta.dir;
const path = join(dir, "records");
const script: Script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8"));
const argv = process.argv.slice(2);
const codex = argv.includes("app-server");
const profile = argv.indexOf("--gemini-dir");
// Profile identity comes from synthetic fixture data, never from recording the environment.
const account = codex ? readFileSync(join(process.env.CODEX_HOME!, "label"), "utf8")
  : profile < 0 ? "default" : basename(argv[profile + 1]!);
function log(kind: RecordLine["kind"], fields: Partial<RecordLine> = {}) {
  const data = JSON.stringify({ kind, pid: process.pid, account, ...fields }) + "\n";
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(data) > 2 ** 20) process.exit(72);
  // Each row is a single write to the end of the file, so the rows of two simulators cannot mix. Only the last row can be
  // seen unfinished, while it is written.
  appendFileSync(path, data, { mode: 0o600 });
}
log("start", { argv, cwd: process.cwd(), names: Object.keys(process.env).sort() });
if (argv[0] === "--version") {
  console.log("1.6.4");
  process.exit(0);
}
if (argv[0] === "grandchild") {
  process.on("SIGTERM", () => log("term"));
  log("grandchild");
  setTimeout(() => process.exit(71), 60_000);
  await new Promise(() => {});
}
if (!codex && argv[0] !== "acp") process.exit(2);

const encode = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
const send = (...frames: object[]) => process.stdout.write(frames.map(encode).join(""));
let sessionId = "fixture-" + process.pid;
let promptId: number;
let action: Action | undefined;
const configOptions = [{ id: "model", name: "Model", category: "model", type: "select",
  currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }] }];
const update = (sessionUpdate: string, data: object) => ({
  method: "session/update", params: { sessionId, update: { sessionUpdate, ...data } },
});
const text = (value: string, thought = false) => update(thought ? "agent_thought_chunk" : "agent_message_chunk",
  { content: { type: "text", text: value } });
const tool = (step: number) => update("tool_call", { name: "mcp_opencodex_read_fixture",
  toolCallId: "tool-" + step, rawInput: { step }, status: "in_progress" });
const error = (message: string) => ({ id: promptId, error: { code: -32603, message } });
const quota = () => error("429 Too Many Requests: RESOURCE_EXHAUSTED");
const done = (stopReason = "end_turn") => ({ id: promptId, result: { stopReason } });
async function gate(name: string) {
  const end = performance.now() + 10_000;
  while (!existsSync(join(dir, name))) {
    if (performance.now() > end) process.exit(70);
    await Bun.sleep(5);
  }
}

async function play(step: Action, ordinal: number) {
  const barrier = "ready-" + ordinal;
  if (step === "tree") {
    const child = spawn(process.execPath, [import.meta.path, "grandchild"], { detached: true, stdio: "ignore" });
    child.unref();
    process.on("SIGTERM", () => log("term"));
    setTimeout(() => process.exit(71), 60_000);
    log("READY", { child: child.pid });
  } else log("READY");
  await gate(barrier);
  switch (step) {
    case "answer": return send(text("answer ✓"), done());
    case "split": {
      process.stderr.write("fixture progress\n".repeat(32_768));
      const bytes = Buffer.from(encode(text("answer ✓")) + encode(done()));
      const cut = bytes.indexOf("✓") + 1;
      process.stdout.write(bytes.subarray(0, 13));
      await Bun.sleep(10);
      process.stdout.write(bytes.subarray(13, cut));
      await Bun.sleep(10);
      log("split");
      return process.stdout.write(bytes.subarray(cut));
    }
    case "exit": process.exit(17);
    case "text-quota":
    case "thought-quota":
      send(text("visible ".repeat(512), step === "thought-quota"));
      await gate("committed-" + ordinal);
      return send(quota());
    case "late-quota":
      process.stdout.on("error", () => {}); // A discarded pipe may already be closed.
      process.on("SIGTERM", () => setTimeout(() => {
        log("late");
        send(text("discarded-late"), tool(99));
        setTimeout(() => process.exit(0), 25);
      }, 10));
      setTimeout(() => process.exit(71), 30_000);
      return send(quota());
    case "quota": return send(quota());
    case "transient": return send(error("HTTP/2 GOAWAY received"));
    case "overload": return send(error("503 Service Unavailable: server overloaded"));
    case "parallel": return send(tool(1), tool(2), tool(2));
    case "tree":
    case "late-tool":
    case "tool": return send(tool(1));
    default: process.exit(73);
  }
}

async function appServer(id: number, method: string) {
  if (method === "turn/start") {
    log("READY");
    await gate("ready-0");
    send({ id, result: { turn: { id: "turn" } } });
    const response = await fetch(script.upstream + "/siwc/" + account, { method: "POST", signal: AbortSignal.timeout(5000) });
    if (response.status !== 429) process.exit(74);
    return send({ method: "turn/completed", params: { threadId: "thread", turn: {
      id: "turn", status: "failed", error: { codexErrorInfo: "rateLimitExceeded", message: "429" },
    } } });
  }
  if (id === undefined) return;
  const result = method === "config/read" ? { config: {} }
    : method === "skills/list" ? { data: [] }
    : method === "model/list" ? { data: [{ id: "gpt-5.4", model: "gpt-5.4" }] }
    : method === "thread/start" ? { thread: { id: "thread" } } : {};
  send({ id, result });
}

for await (const line of createInterface({ input: process.stdin })) {
  log("stdin", { line });
  const { id, method, params } = JSON.parse(line);
  if (codex) await appServer(id, method);
  else if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  else if (method === "session/new" || method === "session/resume") {
    if (method === "session/resume") sessionId = params.sessionId;
    send({ id, result: { sessionId, configOptions } });
  } else if (method === "session/prompt") {
    // Another simulator may be writing the last row, which is not complete without its line break.
    const ordinal = readFileSync(path, "utf8").split("\n").slice(0, -1).filter(row => {
      const record: RecordLine = JSON.parse(row);
      return record.line && JSON.parse(record.line).method === "session/prompt";
    }).length - 1;
    action = script.actions[ordinal]!;
    promptId = id;
    await play(action, ordinal);
  } else if (method === "session/cancel") {
    log("cancelled");
    send(done("cancelled"));
    if (action === "late-tool") {
      // A stale reply and two updates after the client has received the handoff.
      await gate("after-handoff");
      send(quota(), text("discarded-late"), tool(99));
      log("late");
    }
  } else if (id !== undefined) send({ id, result: { configOptions } });
}
