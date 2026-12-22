/** Fake interactive Claude CLI child and request builders shared by the claude-cli SDK tests. */
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createClaudeCliAdapter, type ClaudeCliAdapterDeps } from "../../src/adapters/claude-cli/adapter";
import { CLAUDE_CLI_PROFILE } from "../../src/adapters/claude-cli/profiles";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "./translator-budget";

const enc = new TextEncoder();

export interface InteractiveChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: Writable;
  killed: boolean;
  exitCode: number | null;
  kill: (signal?: string) => boolean;
  receivedFrames: Array<Record<string, unknown>>;
  signals: string[];
  emitFrame: (frame: Record<string, unknown>) => void;
  closeChild: (code?: number) => void;
}

let nextFakePid = 41000;

export function createInteractiveChild(
  onInboundFrame: (frame: Record<string, unknown>, child: InteractiveChild) => void,
  opts: { autoCloseOnKill?: boolean } = {},
): InteractiveChild {
  const child = new EventEmitter() as InteractiveChild;
  child.pid = ++nextFakePid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.receivedFrames = [];
  child.signals = [];
  child.killed = false;
  child.exitCode = null;

  let stdinBuf = "";
  child.stdin = new Writable({
    write(chunk, _encoding, cb) {
      stdinBuf += String(chunk);
      let idx = stdinBuf.indexOf("\n");
      while (idx >= 0) {
        const line = stdinBuf.slice(0, idx).trim();
        stdinBuf = stdinBuf.slice(idx + 1);
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          child.receivedFrames.push(parsed);
          queueMicrotask(() => onInboundFrame(parsed, child));
        }
        idx = stdinBuf.indexOf("\n");
      }
      cb();
    },
  });

  child.emitFrame = (frame: Record<string, unknown>) => {
    if (!child.stdout.destroyed && !child.stdout.writableEnded) {
      child.stdout.write(enc.encode(`${JSON.stringify(frame)}\n`));
    }
  };

  child.closeChild = (code = 0) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    if (!child.stdout.destroyed && !child.stdout.writableEnded) child.stdout.end();
    if (!child.stderr.destroyed && !child.stderr.writableEnded) child.stderr.end();
    child.emit("exit", code);
    child.emit("close", code);
  };

  child.kill = (sig?: string) => {
    child.killed = true;
    child.signals.push(sig ?? "SIGTERM");
    if (opts.autoCloseOnKill !== false) {
      setTimeout(() => child.closeChild(0), 2);
    }
    return true;
  };

  return child;
}

export function makeProvider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "claude-cli",
    baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    ...overrides,
  } as OcxProviderConfig;
}

export function makeOwner(key = "owner-1", controller = new AbortController()) {
  return { owner: { key, signal: controller.signal }, controller };
}

export function makeParsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "claude-sonnet-4-6",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    ...overrides,
  } as OcxParsedRequest;
}

export function makeIncoming(abortSignal?: AbortSignal) {
  return {
    headers: new Headers(),
    translatorBudget: createTestTranslatorBudget(),
    ...(abortSignal ? { abortSignal } : {}),
  };
}

export async function runTurn(
  adapter: ReturnType<typeof createClaudeCliAdapter>,
  req: OcxParsedRequest,
  abortSignal?: AbortSignal,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  await adapter.runTurn!(req, makeIncoming(abortSignal), e => events.push(e));
  return events;
}

export function standardDeps(spawn: ClaudeCliAdapterDeps["spawn"], extra: Partial<ClaudeCliAdapterDeps> = {}): ClaudeCliAdapterDeps {
  return {
    which: () => "/usr/local/bin/claude",
    usageAdmission: async () => ({ state: "ok" }),
    transcriptCapacity: async () => true,
    killGraceMs: 25,
    reapTimeoutMs: 100,
    interruptGraceMs: 40,
    initializeTimeoutMs: 500,
    spawn,
    ...extra,
  };
}
