/**
 * One simulated CLI for the PH-13 cases, on the pattern of sim/acp-child.ts. engine.ts copies it beside a private
 * script.json and starts it through a small shell wrapper, whose first argument names the CLI to imitate.
 * The proxy gives its children a scoped environment, so nothing here depends on a fixture variable.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type Cli = "grok" | "vibe" | "codex" | "claude" | "muse";
/**
 * hold: visible text, then silence. escape: like hold, with the grandchild in a session of its own. pipe: like hold, with
 * a grandchild that keeps the CLI's stdout open, so the end of the CLI does not end the stream.
 */
export type Action = "answer" | "hold" | "quota" | "exit" | "escape" | "pipe";
export interface Script { actions: Action[] }
export interface RecordLine {
  pid: number;
  kind: "start" | "stdin" | "READY" | "cancelled" | "term" | "grandchild";
  argv?: string[];
  cwd?: string;
  /** Names only. A value could be a credential. */
  names?: string[];
  line?: string;
  child?: number;
}

const dir = import.meta.dir;
const records = join(dir, "records");
const [cli, ...argv] = process.argv.slice(2) as [Cli, ...string[]];

function log(kind: RecordLine["kind"], fields: Partial<RecordLine> = {}) {
  const row = JSON.stringify({ kind, pid: process.pid, ...fields }) + "\n";
  if ((statSync(records, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(row) > 2 ** 20) process.exit(72);
  appendFileSync(records, row, { mode: 0o600 });
}
const rows = (): RecordLine[] => readFileSync(records, "utf8").split("\n").slice(0, -1).map(row => JSON.parse(row));

async function until(done: () => boolean) {
  const end = performance.now() + 10_000;
  while (!done()) {
    if (performance.now() > end) process.exit(70);
    await Bun.sleep(5);
  }
}

if (argv[0] === "grandchild") {
  // It outlives a polite request, as a stuck helper would. The timer only bounds a failed run.
  process.on("SIGTERM", () => log("term"));
  log("grandchild");
  setTimeout(() => process.exit(71), 60_000);
  await new Promise(() => {});
}

log("start", { argv, cwd: process.cwd(), names: Object.keys(process.env).sort() });
if (argv[0] === "--version") {
  console.log({ grok: "grok 1.0.116 (d45bc0d81417) [stable]", muse: "muse 1.4.6" }[cli as string] ?? cli + " 1.0.0");
  process.exit(0);
}
if (cli === "claude" && argv[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: false }));
  process.exit(0);
}
process.on("SIGTERM", () => {
  log("term");
  process.exit(143);
});

const script: Script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8"));
const send = (...frames: object[]) => process.stdout.write(frames.map(frame => JSON.stringify(frame) + "\n").join(""));
const rpc = (frame: object) => ({ jsonrpc: "2.0", ...frame });

/** What one CLI says in each situation. "id" is the request that started the turn. */
interface Dialect {
  text(value: string): object;
  done(id: unknown): object[];
  quota(id: unknown): object[];
}
const sessionId = "fixture-" + process.pid;
const acp = (error: object): Dialect => ({
  text: value => rpc({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } } }),
  done: id => [rpc({ id, result: { stopReason: "end_turn" } })],
  quota: id => [rpc({ id, error })],
});
const turn = (status: string, error?: object) => [{ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status, ...(error ? { error } : {}) } } }];
const dialects: Record<Cli, Dialect> = {
  grok: acp({ code: -32603, message: "HTTP 429 Too Many Requests: usage limit reached" }),
  vibe: acp({ code: -31001, message: "Usage limit reached for your plan" }),
  codex: {
    text: delta => ({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", itemId: "item", delta } }),
    done: () => turn("completed"),
    quota: () => turn("failed", { codexErrorInfo: "usageLimitExceeded", message: "429" }),
  },
  claude: {
    text: text => ({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } }),
    done: () => [{ type: "result", subtype: "success", is_error: false, session_id: sessionId, usage: { input_tokens: 3, output_tokens: 2 } }],
    quota: () => [{ type: "result", subtype: "success", is_error: true, session_id: sessionId, result: "You've hit your weekly limit" }],
  },
  muse: {
    text: () => rpc({ method: "usage/updated", params: { observedAtMs: Date.now(),
      window: { usedPercent: 42, windowDurationMins: 300 }, weekly: { usedPercent: 17 } } }),
    done: id => [rpc({ id, result: { models: [{ id: "muse-spark-1.3" }] } })],
    quota: id => [rpc({ id, error: { code: -32001, message: "429 Too Many Requests", data: { kind: "overloaded" } } })],
  },
};

/** One scripted turn. The runner has seen both live processes before the gate opens. */
async function play(id: unknown) {
  const ordinal = rows().filter(row => row.kind === "READY").length;
  const action = script.actions[ordinal];
  if (!action) process.exit(73);
  const helper = spawn(process.execPath, [import.meta.path, cli, "grandchild"], { detached: action === "escape", stdio: ["ignore", action === "pipe" ? "inherit" : "ignore", "ignore"] });
  await until(() => rows().some(row => row.kind === "grandchild" && row.pid === helper.pid));
  log("READY", { child: helper.pid });
  await until(() => existsSync(join(dir, "ready-" + ordinal)));
  const { text, done, quota } = dialects[cli];
  switch (action) {
    case "answer": return send(text("answer ✓"), ...done(id));
    case "quota": return send(...quota(id));
    case "exit": process.exit(17);
    default: return send(text("visible"));
  }
}

let held: unknown;
for await (const line of createInterface({ input: process.stdin })) {
  log("stdin", { line });
  const frame = JSON.parse(line);
  const { id, method } = frame;
  if (cli === "claude") {
    if (frame.type === "control_request") {
      if (frame.request.subtype === "interrupt") log("cancelled");
      send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } });
    } else {
      send({ type: "system", subtype: "init", session_id: sessionId, mcp_servers: [] });
      await play(undefined);
    }
    continue;
  }
  if (method === "session/cancel" || method === "turn/interrupt") {
    log("cancelled");
    if (cli === "codex") send({ id, result: {} }, ...turn("interrupted"));
    else send(rpc({ id: held, result: { stopReason: "cancelled" } }));
    continue;
  }
  if (id === undefined) continue;
  const starts = method === "session/prompt" || method === "turn/start" || method === "model/list" && cli === "muse";
  if (starts) {
    held = id;
    if (cli === "codex") send({ id, result: { turn: { id: "turn" } } });
    // Not awaited, so that a cancel is still read while the turn is held.
    void play(id);
    continue;
  }
  const result: Record<string, object> = {
    "initialize": cli === "muse" ? { schema: { version: 1, fingerprint: "fixture" } } : { protocolVersion: 1, agentCapabilities: {} },
    "session/new": { sessionId, ...(cli === "grok" ? { configOptions: [{ id: "model", name: "Model", category: "model", type: "select",
      currentValue: "grok-build", options: [{ value: "grok-build", name: "Grok Build" }] }] } : {}) },
    "config/read": { config: {} },
    "skills/list": { data: [] },
    "thread/start": { thread: { id: "thread" } },
  };
  send(cli === "codex" ? { id, result: result[method] ?? {} } : rpc({ id, result: result[method] ?? {} }));
}
// A one-shot Claude turn gets its whole input at once. Every other CLI ends with its input.
if (cli !== "claude") process.exit(0);
