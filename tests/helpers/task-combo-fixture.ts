import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { getDefaultConfig } from "../../src/config/proxy-env";
import type { OcxConfig } from "../../src/types";

export class FakeAgyChild extends EventEmitter {
stdin = new PassThrough();
stdout = new PassThrough();
stderr = new PassThrough();
pid = 7171;
exitCode: number | null = null;
signalCode: NodeJS.Signals | null = null;
kill(): boolean { return true; }
emitFrame(frame: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify(frame)}\n`); }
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
  category: "mode",
  type: "select",
  currentValue: "default",
  options: [
    { value: "default", name: "Default" },
    { value: "accept-edits", name: "Accept edits" },
  ],
},
];

const tempRoots: string[] = [];
let inheritedRecursionMarkers: { active: string | undefined; depth: string | undefined };

export function makeTempDir(prefix: string): string {
const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
tempRoots.push(dir);
return dir;
}

export function makeConfig(workspace: string, executionMode: "default" | "accept-edits" = "default"): OcxConfig {
return {
  ...getDefaultConfig(),
  defaultProvider: "openai",
  providers: {
    openai: {
      adapter: "openai-responses",
      authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      models: ["gpt-6-luna", "gpt-6.1-sol"],
    },
    "antigravity-acp": {
      adapter: "agy-acp",
      baseUrl: "https://antigravity.google/docs/cli/acp",
      models: ["gemini-4-neon", "gemini-3.8-flash"],
    },
  },
  agyDelegation: {
    enabled: true,
    allowedWorkspaces: [workspace],
    executionMode,
  },
  taskDelegationCombos: {
    default: {
      gptTargets: [{ provider: "openai", model: "gpt-6.1-sol", reasoningEffort: "medium" }],
      agyTargets: [
        { model: "gemini-3.8-flash", reasoningEfforts: ["low", "medium", "high"], costTier: "low" },
        { model: "gemini-4-neon", reasoningEfforts: ["medium", "high"], costTier: "high" },
      ],
    },
  },
};
}

export function attachFakeAgySession(
child: FakeAgyChild,
sessionId: string,
onPrompt: (text: string, msgId: unknown, frame: Record<string, unknown>) => void,
): { frames: Array<{ method?: string; params?: Record<string, unknown> }>; cancels: Array<Record<string, unknown>> } {
const frames: Array<{ method?: string; params?: Record<string, unknown> }> = [];
const cancels: Array<Record<string, unknown>> = [];
let currentOptions = structuredClone(DEFAULT_CONFIG_OPTIONS);
let buf = "";
child.stdin.setEncoding("utf8");
child.stdin.on("data", chunk => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    frames.push(msg);
    if (msg.method === "initialize") {
      child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: currentOptions } });
    } else if (msg.method === "session/resume") {
      child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? sessionId, configOptions: currentOptions } });
    } else if (msg.method === "session/set_config_option") {
      const configId = msg.params?.configId;
      const value = msg.params?.value;
      if (typeof value !== "string") throw new Error("Expected a string config option");
      currentOptions = currentOptions.map(opt => opt.id === configId ? { ...opt, currentValue: value } : opt);
      child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
    } else if (msg.method === "session/prompt") {
      const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt as Array<{ text?: string }> : [];
      onPrompt(blocks.map(b => b.text ?? "").join("\n"), msg.id, msg);
    } else if (msg.method === "session/cancel") {
      cancels.push(msg);
    }
  }
});
return { frames, cancels };
}

export function makeTempWorkspace(root: string, suffix: string): TurnWorkspace {
const dir = join(root, `temp-${suffix}`);
const tmp = join(dir, ".tmp");
mkdirSync(tmp, { recursive: true });
return {
  dir,
  tmp,
  remove: async () => { rmSync(dir, { recursive: true, force: true }); },
};
}

export function prepareFixture() {
  inheritedRecursionMarkers = {
    active: process.env.OCX_AGY_DELEGATION_ACTIVE,
    depth: process.env.OCX_AGY_DELEGATION_DEPTH,
  };
  delete process.env.OCX_AGY_DELEGATION_ACTIVE;
  delete process.env.OCX_AGY_DELEGATION_DEPTH;
}

export function restoreFixture() {
  if (inheritedRecursionMarkers.active === undefined) delete process.env.OCX_AGY_DELEGATION_ACTIVE; else process.env.OCX_AGY_DELEGATION_ACTIVE = inheritedRecursionMarkers.active;
  if (inheritedRecursionMarkers.depth === undefined) delete process.env.OCX_AGY_DELEGATION_DEPTH; else process.env.OCX_AGY_DELEGATION_DEPTH = inheritedRecursionMarkers.depth;
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
}
