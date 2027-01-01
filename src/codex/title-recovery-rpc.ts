import type { TitleCandidate } from "../server/title-recovery-events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { CODEX_HOME } from "./paths";

const binary = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

type Thread = { id: string; name: string; source: string; preview: string; createdAt: number };
type Call = (method: string, params: object) => Promise<{ thread: Thread; data: { id: string; items: { type: string }[] }[] }>;

export async function desktopRpc<T>(signal: AbortSignal, run: (call: Call) => Promise<T>, executable = binary) {
  signal.throwIfAborted();
  const child = spawn(executable, ["app-server"], {
    cwd: CODEX_HOME, env: { HOME: homedir(), CODEX_HOME, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"],
  });
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const stop = () => { reader.close(); child.kill(); };
  child.on("error", () => reader.close());
  child.stdin.on("error", stop);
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

export async function fallbackName(call: Call, candidate: TitleCandidate) {
  const { threadId, turnId, excerpt } = candidate;
  const { thread } = await call("thread/read", { threadId, includeTurns: false });
  if (thread.id !== threadId || thread.source !== "vscode" || !thread.name || !thread.preview
    || Math.abs(Date.now() - thread.createdAt * 1000) > 180000) return;
  const first = thread.preview.trim();
  const name = thread.name;
  if (first.slice(0, 160) !== excerpt || (name !== first && !(name.length >= 20
    && name.endsWith("…") && first.startsWith(name.slice(0, -1))))) return;
  const { data } = await call("thread/turns/list", { threadId, limit: 1, sortDirection: "asc" });
  if (data[0]?.id === turnId && data[0].items[0]?.type === "userMessage") return name;
}

export async function replaceDesktopTitle(candidate: TitleCandidate, previous: string, name: string, signal: AbortSignal) {
  await desktopRpc(signal, async call => {
    const { thread } = await call("thread/read", { threadId: candidate.threadId, includeTurns: false });
    if (thread.id === candidate.threadId && thread.name === previous) {
      await call("thread/name/set", { threadId: candidate.threadId, name });
    }
  });
}
