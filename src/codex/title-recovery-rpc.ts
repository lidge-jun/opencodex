import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { CODEX_HOME } from "./paths";

const binary = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
type Row = { id: string; thread_name: string; updated_at: string };
type Thread = { id: string; name: string; source: string; preview: string; createdAt: number };
type Call = (method: string, params: object) => Promise<{ thread: Thread }>;

export async function desktopRpc<T>(signal: AbortSignal, run: (call: Call) => Promise<T>) {
  signal.throwIfAborted();
  const child = spawn(binary, ["app-server"], {
    cwd: CODEX_HOME, env: { HOME: homedir(), CODEX_HOME, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.on("error", () => child.stdout.destroy());
  child.stdin.on("error", () => child.kill());
  const stop = () => { child.kill(); };
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, 15000);
  let seq = 0;
  const call: Call = async (method, params) => {
    signal.throwIfAborted();
    const id = ++seq;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw Error("Desktop unavailable");
      const message = JSON.parse(line.value);
      if (message.id !== id || message.method) continue;
      if (message.error) throw Error("Desktop request failed");
      return message.result;
    }
  };
  try {
    await call("initialize", { clientInfo: { name: "ocx_title_recovery", version: "1" } });
    child.stdin.write('{"jsonrpc":"2.0","method":"initialized","params":{}}\n');
    return await run(call);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    stop();
  }
}

async function matches(call: Call, row: Row) {
  const { thread } = await call("thread/read", { threadId: row.id, includeTurns: false });
  const age = Date.parse(row.updated_at) - thread.createdAt * 1000;
  const name = row.thread_name;
  const first = thread.preview.trim();
  return thread.id === row.id && thread.source === "vscode" && thread.name === name && age >= 0 && age < 120000
    && (first === name || (name.length >= 20 && name.endsWith("…") && first.startsWith(name.slice(0, -1))));
}

export function readDesktopTitle(row: Row, signal: AbortSignal) {
  return desktopRpc(signal, call => matches(call, row));
}

export function replaceDesktopTitle(row: Row, name: string, signal: AbortSignal, unchanged: () => Promise<boolean>) {
  return desktopRpc(signal, async call => {
    if (await matches(call, row) && await unchanged()) await call("thread/name/set", { threadId: row.id, name });
  });
}
