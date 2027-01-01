import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

export class FakeAgyChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }

  emitFrame(frame: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  finishExit(code = 0): void {
    this.exitCode = code;
    this.stdout.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

export const DEFAULT_CONFIG_OPTIONS = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "auto", name: "Auto" },
    ],
  },
];

export function attachScriptedAcp(
  child: FakeAgyChild,
  onPrompt: (params: { sessionId: string; promptText: string; frameId: unknown }) => void,
): { sawMethods: string[]; receivedInit: Record<string, unknown>[]; receivedNew: Record<string, unknown>[] } {
  const sawMethods: string[] = [];
  const receivedInit: Record<string, unknown>[] = [];
  const receivedNew: Record<string, unknown>[] = [];
  let buf = "";
  let currentOptions = structuredClone(DEFAULT_CONFIG_OPTIONS);

  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      if (!msg.method) continue;
      sawMethods.push(msg.method);
      if (msg.method === "initialize") {
        receivedInit.push(msg.params ?? {});
        child.emitFrame({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: {} },
        });
      } else if (msg.method === "session/new") {
        receivedNew.push(msg.params ?? {});
        child.emitFrame({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "sess-1", configOptions: currentOptions },
        });
      } else if (msg.method === "session/set_config_option") {
        const configId = msg.params?.configId;
        const value = msg.params?.value;
        if (typeof value !== "string") throw new Error("Expected a string config option");
        currentOptions = currentOptions.map(opt => (opt.id === configId ? { ...opt, currentValue: value } : opt));
        child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
      } else if (msg.method === "session/prompt") {
        const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt as Array<{ text?: string }> : [];
        const promptText = promptBlocks.map(b => b.text ?? "").join("\n");
        onPrompt({
          sessionId: String(msg.params?.sessionId ?? ""),
          promptText,
          frameId: msg.id,
        });
      }
    }
  });
  return { sawMethods, receivedInit, receivedNew };
}
