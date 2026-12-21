import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  buildArgs,
  buildChildEnv,
  clearClaudeCliSessionsForTests,
  createClaudeCliAdapter,
  type ClaudeCliAdapterDeps,
} from "../../src/adapters/claude-cli/adapter";
import { CLAUDE_CLI_PROFILE, clearClaudeCliBinaryCache } from "../../src/adapters/claude-cli/profiles";
import { CLAUDE_STRUCTURED_OUTPUT_LIMITS } from "../../src/adapters/claude-cli/structured-output";
import {
  getClaudeCliSessionPoolSnapshotForTests,
  getClaudeContinuityHistory,
  keepClaudeFallbackHistory,
  waitForPendingClaudeRetirementsForTests,
} from "../../src/adapters/claude-cli/session-pool";
import { hashCanonicalClaudeMessage } from "../../src/adapters/claude-cli/stable-replay";
import { createClaudeProcessRegistry, trackClaudeChild } from "../../src/adapters/claude-cli/shutdown";
import {
  attachClaudeUsageDiagnostics,
  classifyClaudeInboundFrame,
  createClaudeTurnDiagnosticsState,
  handleInboundControlRequest,
  observeClaudeDiagnosticsFrame,
  parseClaudeCacheMissTelemetry,
  parseValidAutoCompactWindow,
} from "../../src/adapters/claude-cli/stream-control";
import {
  resetOptionalShutdownHooksForTests,
  runOptionalShutdownHooks,
} from "../../src/lib/optional-shutdown-hooks";
import type { AdapterEvent, OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const enc = new TextEncoder();

beforeEach(async () => {
  clearClaudeCliBinaryCache();
  await clearClaudeCliSessionsForTests();
  resetOptionalShutdownHooksForTests();
});

afterEach(async () => {
  await clearClaudeCliSessionsForTests();
  resetOptionalShutdownHooksForTests();
});

interface InteractiveChild extends EventEmitter {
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

function createInteractiveChild(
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

function makeProvider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "claude-cli",
    baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    ...overrides,
  } as OcxProviderConfig;
}

function makeOwner(key = "owner-1", controller = new AbortController()) {
  return { owner: { key, signal: controller.signal }, controller };
}

function makeParsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "claude-sonnet-4-6",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    ...overrides,
  } as OcxParsedRequest;
}

function makeIncoming(abortSignal?: AbortSignal) {
  return {
    headers: new Headers(),
    translatorBudget: createTestTranslatorBudget(),
    ...(abortSignal ? { abortSignal } : {}),
  };
}

async function runTurn(
  adapter: ReturnType<typeof createClaudeCliAdapter>,
  req: OcxParsedRequest,
  abortSignal?: AbortSignal,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  await adapter.runTurn!(req, makeIncoming(abortSignal), e => events.push(e));
  return events;
}

function standardDeps(spawn: ClaudeCliAdapterDeps["spawn"], extra: Partial<ClaudeCliAdapterDeps> = {}): ClaudeCliAdapterDeps {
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

describe("1. Zero prompt-cache breakage: persistent SDK sessions, live reuse & --resume", () => {
  async function startSession(firstText = "x".repeat(200_001), fail?: "reap" | "resume" | "storage") {
    const { owner, controller } = makeOwner("storage-continuity");
    const children: InteractiveChild[] = [];
    const state = {
      check: async (): Promise<boolean | "busy"> => fail !== "storage",
      sends: 0,
      spawns: 0,
    };
    const adapter = createClaudeCliAdapter(makeProvider(), standardDeps((_file, args) => {
      state.spawns++;
      const child = createInteractiveChild((frame, child) => {
        if (frame.type === "control_request") {
          if (fail === "resume" && args.some(arg => arg.startsWith("--resume="))) {
            child.closeChild(1);
            return;
          }
          child.emitFrame({ type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response: { commands: [] } } });
        } else if (frame.type === "user") {
          state.sends++;
          child.emitFrame({ type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } } });
          child.emitFrame({ type: "result", subtype: "success", is_error: false, session_id: "storage-session",
            usage: { input_tokens: 5, output_tokens: 2 } });
          if (args.includes("--no-session-persistence")) child.closeChild();
        }
      }, { autoCloseOnKill: fail !== "reap" || state.spawns > 1 });
      children.push(child);
      return child as unknown as ChildProcess;
    }, { transcriptCapacity: () => state.check(), maxKeptSessions: 1,
      ...(fail && fail !== "storage" ? { maxLiveSessions: 0, reapTimeoutMs: 25 } : {}) }));
    const first: OcxMessage = { role: "user", content: firstText, timestamp: 1 };
    const start = makeParsed({ _acpResumeOwner: owner, context: { messages: [first] } });
    expect((await runTurn(adapter, start)).at(-1)?.type).toBe("done");
    const follow = makeParsed({ _acpResumeOwner: owner, context: { messages: [
      first, { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 2 },
      { role: "user", content: "next", timestamp: 3 },
    ] } });
    return { adapter, follow, state, controller, children };
  }

  test("an owned stateless start guards follow-ups even after storage recovers", async () => {
    const { adapter, follow, state } = await startSession(undefined, "storage");
    expect(getClaudeCliSessionPoolSnapshotForTests().keptCount).toBe(0);
    for (const capacity of [false, "busy", true] as const) {
      state.check = async () => capacity;
      expect((await runTurn(adapter, follow)).at(-1)).toMatchObject({
        type: "error", status: capacity === "busy" ? 503 : 413,
      });
    }
    expect(state.sends).toBe(1);
    expect(state.spawns).toBe(1);
    // The same key on a different lifetime has no claim on these hashes.
    expect(getClaudeContinuityHistory(makeOwner("storage-continuity").owner)).toBeUndefined();
    const owner = follow._acpResumeOwner!;
    expect(getClaudeContinuityHistory(owner)?.expectedHashes).toHaveLength(2);
    await runOptionalShutdownHooks();
    expect(getClaudeContinuityHistory(owner)).toBeUndefined();
  });

  test("stateless turns advance the exact prefix and replace edited history under the same owner", async () => {
    const { adapter, follow, state } = await startSession("small", "storage");
    const owner = follow._acpResumeOwner!;
    follow.context.messages[2] = { role: "user", content: "x".repeat(200_001), timestamp: 3 };
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    follow.context.messages.push(
      { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 4 },
      { role: "user", content: "next", timestamp: 5 },
    );
    expect(getClaudeContinuityHistory(owner)?.expectedHashes).toEqual(follow.context.messages.slice(0, 4).map(hashCanonicalClaudeMessage));
    expect((await runTurn(adapter, follow)).at(-1)).toMatchObject({ type: "error", status: 413 });
    expect(state.sends).toBe(2);
    follow.context.messages[3] = { role: "assistant", content: [{ type: "text", text: "edited" }], timestamp: 4 };
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    expect(getClaudeContinuityHistory(owner)?.expectedHashes).toHaveLength(6);
    expect(state.sends).toBe(3);
    expect((await runTurn(adapter, makeParsed({ _acpResumeOwner: makeOwner("other").owner }))).at(-1)?.type).toBe("done");
    expect(getClaudeContinuityHistory(owner)).toBeUndefined();
  });

  test("a lossy storage fallback fails before dispatch and preserves the matching session", async () => {
    const { adapter, follow, state } = await startSession();
    state.check = async () => "busy" as const;
    expect(await runTurn(adapter, follow)).toEqual([expect.objectContaining({
      type: "error", status: 503, code: "claude_transcript_check_busy", retryable: true,
    })]);
    expect(state.sends).toBe(1);
    state.check = async () => false;
    expect(await runTurn(adapter, follow)).toEqual([expect.objectContaining({
      type: "error", status: 413, code: "context_length_exceeded", retryable: false,
    })]);
    expect(state.sends).toBe(1);
    state.check = async () => true;
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    expect(state.sends).toBe(2);
    expect(state.spawns).toBe(1);
  });

  for (const capacity of [true, false, "busy"] as const) {
    test(`eviction during transcript check (${capacity}) refuses lossy replay before dispatch`, async () => {
      const { adapter, follow, state } = await startSession();
      const peer = makeOwner("unrelated").owner;
      const history = getClaudeContinuityHistory(follow._acpResumeOwner!)!;
      keepClaudeFallbackHistory(peer, history, { maxKeptSessions: 1 }, { observedSession: undefined });
      const other = makeParsed({ _acpResumeOwner: makeOwner("other").owner });
      state.check = async () => {
        // Let another owner fill the one-entry pool while this check is pending.
        state.check = async () => true;
        expect((await runTurn(adapter, other)).at(-1)?.type).toBe("done");
        expect(getClaudeCliSessionPoolSnapshotForTests().entries.map(e => e.ownerKey)).toEqual(["other"]);
        return capacity;
      };
      expect(await runTurn(adapter, follow)).toEqual([expect.objectContaining(capacity === "busy"
        ? { type: "error", status: 503, code: "claude_transcript_check_busy", retryable: true }
        : { type: "error", status: 413, code: "context_length_exceeded", retryable: false })]);
      expect(getClaudeContinuityHistory(peer)).toBe(history);
      expect((await runTurn(adapter, follow)).at(-1)).toMatchObject({ type: "error", status: 413 });
      expect([state.sends, state.spawns]).toEqual([2, 2]);
    });
  }

  test("owner revocation during the storage check cannot dispatch a stateless turn", async () => {
    const { adapter, follow, state, controller } = await startSession();
    state.check = async () => {
      controller.abort();
      return true;
    };
    expect(await runTurn(adapter, follow)).toEqual([expect.objectContaining({ type: "error", retryable: false })]);
    expect(state.spawns).toBe(1);
    expect(state.sends).toBe(1);
    expect(getClaudeCliSessionPoolSnapshotForTests().keptCount).toBe(0);
  });

  test("successful stateless turns protect continuity across session eviction and storage recovery", async () => {
    const { adapter, follow, state, controller } = await startSession("small");
    const append = (text: string) => follow.context.messages.push(
      { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 4 },
      { role: "user", content: text, timestamp: 5 },
    );
    state.check = async () => false;
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    expect(getClaudeContinuityHistory(follow._acpResumeOwner!)?.expectedHashes).toHaveLength(4);
    state.check = async () => true;
    expect((await runTurn(adapter, makeParsed({ _acpResumeOwner: makeOwner("other").owner }))).at(-1)?.type).toBe("done");
    expect(getClaudeCliSessionPoolSnapshotForTests().entries.map(e => e.ownerKey)).toEqual(["other"]);
    state.check = async () => false;
    append("x".repeat(200_001));
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    append("another");
    for (const capacity of [false, true]) {
      state.check = async () => capacity;
      expect(await runTurn(adapter, follow)).toEqual([expect.objectContaining({
        type: "error", status: 413, code: "context_length_exceeded", retryable: false,
      })]);
    }
    expect(state.spawns).toBe(4);
    expect(state.sends).toBe(4);
    controller.abort();
    follow._acpResumeOwner = makeOwner("storage-continuity").owner;
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
  });

  for (const capacity of [false, "busy", true] as const) {
    test(`a divergent stateless turn cannot hide a retained prefix (capacity: ${capacity})`, async () => {
      const { adapter, follow, state } = await startSession();
      const owner = follow._acpResumeOwner!;
      state.check = async () => false;
      expect((await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }))).at(-1)?.type).toBe("done");
      const fallback = getClaudeContinuityHistory(owner);
      expect(fallback?.expectedHashes).toHaveLength(2);
      state.check = async () => {
        if (capacity === true) {
          state.check = async () => true;
          expect((await runTurn(adapter, makeParsed({ _acpResumeOwner: makeOwner("other").owner }))).at(-1)?.type).toBe("done");
        }
        return capacity;
      };
      expect((await runTurn(adapter, follow)).at(-1)).toMatchObject({ type: "error", status: capacity === "busy" ? 503 : 413 });
      expect(getClaudeContinuityHistory(owner)).toBe(fallback);
      if (capacity === true) {
        expect(getClaudeCliSessionPoolSnapshotForTests().entries.map(e => e.ownerKey)).toEqual(["other"]);
        expect((await runTurn(adapter, follow)).at(-1)).toMatchObject({ type: "error", status: 413 });
      } else {
        expect(state.sends).toBe(2);
        state.check = async () => true;
        expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
      }
      expect([state.sends, state.spawns]).toEqual([3, capacity === true ? 3 : 2]);
    });
  }

  test("a newer stateless prefix never advances the actual persistent session", async () => {
    const { adapter, follow, state, children } = await startSession("small");
    state.check = async () => false;
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    expect(getClaudeCliSessionPoolSnapshotForTests().entries[0]?.expectedHashCount).toBe(2);
    follow.context.messages.push(
      { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 4 },
      { role: "user", content: "after recovery", timestamp: 5 },
    );
    state.check = async () => true;
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    const delta = JSON.stringify(children[0]!.receivedFrames.at(-1));
    expect(delta).toContain("next");
    expect(delta).toContain("after recovery");
    expect(state.spawns).toBe(2);
    expect(getClaudeContinuityHistory(follow._acpResumeOwner!)?.expectedHashes).toHaveLength(6);
  });

  test("a late stateless completion cannot shadow a newer persistent session", async () => {
    const { adapter, follow } = await startSession("small");
    const owner = follow._acpResumeOwner!;
    const old = getClaudeContinuityHistory(owner)!;
    expect((await runTurn(adapter, follow)).at(-1)?.type).toBe("done");
    const latest = getClaudeContinuityHistory(owner)!;
    expect(latest.expectedHashes).toHaveLength(4);
    keepClaudeFallbackHistory(owner, old, {}, { observedSession: old });
    expect(getClaudeContinuityHistory(owner)).toBe(latest);
  });

  test("a failed cold resume cannot switch to a lossy fresh replay", async () => {
    const { adapter, follow, state } = await startSession(undefined, "resume");
    expect((await runTurn(adapter, follow)).at(-1)).toMatchObject({ type: "error", status: 413 });
    expect(state.spawns).toBe(2);
    expect(state.sends).toBe(1);
  });

  for (const large of [true, false]) {
    test(`failed reaping permits only lossless fresh replay (large=${large})`, async () => {
      const { adapter, follow, state, children } = await startSession(large ? undefined : "short", "reap");
      try {
        const result = await runTurn(adapter, follow);
        if (large) {
          expect(result).toEqual([expect.objectContaining({
            type: "error", status: 413, code: "context_length_exceeded", retryable: false,
          })]);
          expect((await runTurn(adapter, follow)).at(-1)).toMatchObject({ type: "error", status: 413 });
        } else {
          expect(result.at(-1)?.type).toBe("done");
          expect(JSON.stringify(children[1]!.receivedFrames)).toContain("short");
        }
        expect(state.spawns).toBe(large ? 1 : 2);
        expect(state.sends).toBe(large ? 1 : 2);
      } finally {
        children[0]!.closeChild();
      }
    });
  }

  test("multi-turn owned conversation reuses live process and sends ONLY the delta turn", async () => {
    const { owner } = makeOwner("conv-live-1");
    const spawnedArgs: string[][] = [];
    const promptFiles: string[] = [];
    const children: InteractiveChild[] = [];
    let turnNumber = 0;

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        spawnedArgs.push([...args]);
        const promptPath = args[args.indexOf("--system-prompt-file") + 1]!;
        promptFiles.push(promptPath);
        if (process.platform !== "win32") expect(statSync(promptPath).mode & 0o777).toBe(0o600);

        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request") {
            const req = frame.request as Record<string, unknown>;
            if (req.subtype === "initialize") {
              child.emitFrame({
                type: "control_response",
                response: { subtype: "success", request_id: frame.request_id, response: { commands: [] } },
              });
            }
            return;
          }
          if (frame.type === "user") {
            turnNumber += 1;
            if (turnNumber === 1) {
              child.emitFrame({
                type: "system",
                subtype: "init",
                session_id: "sess-cli-canonical-1",
                capabilities: ["interrupt_cancel_queued", "future_unknown_cap"],
              });
              child.emitFrame({
                type: "stream_event",
                event: {
                  type: "message_start",
                  message: {
                    id: "msg_1",
                    usage: { input_tokens: 10, cache_creation_input_tokens: 500, cache_read_input_tokens: 0 },
                  },
                },
              });
              child.emitFrame({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "Answer 1" } },
              });
              child.emitFrame({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: "sess-cli-canonical-1",
                usage: {
                  input_tokens: 10,
                  output_tokens: 20,
                  cache_creation_input_tokens: 500,
                  cache_read_input_tokens: 0,
                  cache_creation: { ephemeral_1h_input_tokens: 500 },
                },
              });
            } else {
              child.emitFrame({
                type: "stream_event",
                event: {
                  type: "message_start",
                  message: {
                    id: "msg_2",
                    usage: { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 530 },
                  },
                },
              });
              child.emitFrame({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "Answer 2" } },
              });
              child.emitFrame({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: "sess-cli-canonical-1",
                usage: { input_tokens: 5, output_tokens: 15, cache_creation_input_tokens: 0, cache_read_input_tokens: 530 },
              });
            }
          }
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }),
    );

    const u1: OcxMessage = { role: "user", content: "First question", timestamp: 1 };
    const events1 = await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { systemPrompt: ["Be helpful."], messages: [u1] },
    }));
    expect(events1.find(e => e.type === "text_delta")).toMatchObject({ text: "Answer 1" });
    expect(events1.at(-1)).toMatchObject({
      type: "done",
      stopReason: "stop",
      usage: {
        inputTokens: 510,
        outputTokens: 20,
        totalTokens: 530,
        cacheCreationInputTokens: 500,
        cacheCreation1hInputTokens: 500,
      },
    });
    expect((events1.at(-1) as Extract<AdapterEvent, { type: "done" }>).usage?.cachedInputTokens).toBeUndefined();
    expect(spawnedArgs).toHaveLength(1);
    expect(spawnedArgs[0]).not.toContain("--no-session-persistence");
    expect(spawnedArgs[0]).toContain("--permission-prompt-tool");
    expect(spawnedArgs[0]!.some(a => a.startsWith("--session-id="))).toBe(true);
    expect(spawnedArgs[0]).toContain("--tools");
    expect(spawnedArgs[0]![spawnedArgs[0]!.indexOf("--tools") + 1]).toBe("");
    expect(spawnedArgs[0]).toContain("--strict-mcp-config");
    expect(spawnedArgs[0]![spawnedArgs[0]!.indexOf("--setting-sources") + 1]).toBe("");

    // Turn 2: must reuse live child (0 new spawns!) and send ONLY the delta user message.
    const a1: OcxMessage = { role: "assistant", content: [{ type: "text", text: "Answer 1" }], timestamp: 2 };
    const u2: OcxMessage = { role: "user", content: "Second follow-up", timestamp: 3 };
    const events2 = await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { systemPrompt: ["Be helpful."], messages: [u1, a1, u2] },
    }));
    expect(events2.find(e => e.type === "text_delta")).toMatchObject({ text: "Answer 2" });
    expect(events2.at(-1)).toMatchObject({
      type: "done",
      usage: {
        inputTokens: 535,
        outputTokens: 15,
        cachedInputTokens: 530,
        cacheReadInputTokens: 530,
      },
    });
    expect(spawnedArgs).toHaveLength(1);
    const userFrames = children[0]!.receivedFrames.filter(f => f.type === "user");
    expect(userFrames).toHaveLength(2);
    const turn2Payload = JSON.stringify(userFrames[1]);
    expect(turn2Payload).toContain("Second follow-up");
    expect(turn2Payload).not.toContain("First question");
    expect(turn2Payload).not.toContain("Answer 1");
    expect(userFrames[1]!.session_id).toBe("sess-cli-canonical-1");
    expect(existsSync(promptFiles[0]!)).toBe(true);
  });

  test("idle live TTL eviction drops live child while --resume=<session_id> continues with delta only", async () => {
    const { owner } = makeOwner("conv-resume-ttl");
    const spawnedArgs: string[][] = [];
    const spawnedEnvs: Array<Record<string, string>> = [];
    const children: InteractiveChild[] = [];

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args, options) => {
        spawnedArgs.push([...args]);
        spawnedEnvs.push({ ...(options.env as Record<string, string>) });
        const spawnIdx = children.length;
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: "sess-resume-42" });
            child.emitFrame({
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: spawnIdx === 0 ? "First reply" : "Resumed reply" } },
            });
            child.emitFrame({
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: "sess-resume-42",
              usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: spawnIdx === 0 ? 0 : 400 },
            });
          }
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }, { liveTtlMs: 30, resumeTtlMs: 5_000 }),
    );

    const u1: OcxMessage = { role: "user", content: "Turn 1", timestamp: 1 };
    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner, context: { messages: [u1] } }));
    expect(getClaudeCliSessionPoolSnapshotForTests().liveCount).toBe(1);

    // Wait for live TTL eviction (process closed, sessionId kept for cold --resume).
    await new Promise(resolve => setTimeout(resolve, 65));
    const snap = getClaudeCliSessionPoolSnapshotForTests();
    expect(snap.keptCount).toBe(1);
    expect(snap.liveCount).toBe(0);
    expect(children[0]!.killed).toBe(true);

    // Turn 2 must launch with `--resume=sess-resume-42`, `MCP_CONNECTION_NONBLOCKING=0`, and send ONLY delta.
    const a1: OcxMessage = { role: "assistant", content: [{ type: "text", text: "First reply" }], timestamp: 2 };
    const u2: OcxMessage = { role: "user", content: "Turn 2 after idle", timestamp: 3 };
    const events2 = await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { messages: [u1, a1, u2] },
    }));
    expect(events2.find(e => e.type === "text_delta")).toMatchObject({ text: "Resumed reply" });
    expect(spawnedArgs).toHaveLength(2);
    expect(spawnedArgs[1]).toContain("--resume=sess-resume-42");
    expect(spawnedArgs[1]!.some(a => a.startsWith("--session-id="))).toBe(false);
    expect(spawnedEnvs[1]!.MCP_CONNECTION_NONBLOCKING).toBe("0");
    // Same staged prompt file reused across resume without temp dir churn!
    expect(spawnedArgs[1]![spawnedArgs[1]!.indexOf("--system-prompt-file") + 1])
      .toBe(spawnedArgs[0]![spawnedArgs[0]!.indexOf("--system-prompt-file") + 1]);
    const resumedUser = children[1]!.receivedFrames.find(f => f.type === "user")!;
    expect(JSON.stringify(resumedUser)).toContain("Turn 2 after idle");
    expect(JSON.stringify(resumedUser)).not.toContain("Turn 1");
    expect(JSON.stringify(resumedUser)).not.toContain("First reply");
  });

  test("tool-capture loop interrupts parked child, resumes via --resume with delta TOOL RESULT, then reuses live child", async () => {
    const { owner } = makeOwner("conv-tool-loop");
    const spawnedArgs: string[][] = [];
    const children: InteractiveChild[] = [];
    const tools = [{
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    }];

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        spawnedArgs.push([...args]);
        const spawnIdx = children.length;
        let resumedTurns = 0;
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request") {
            const req = frame.request as Record<string, unknown>;
            if (req.subtype === "initialize" || req.subtype === "interrupt") {
              child.emitFrame({
                type: "control_response",
                response: { subtype: "success", request_id: frame.request_id, response: {} },
              });
            }
            return;
          }
          if (frame.type === "user") {
            if (spawnIdx === 0) {
              child.emitFrame({
                type: "system",
                subtype: "init",
                session_id: "sess-tool-1",
                mcp_servers: [{ name: "opencodex", status: "connected" }],
              });
              child.emitFrame({
                type: "stream_event",
                event: {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "tool_use", id: "call_1", name: "mcp__opencodex__read_file" },
                },
              });
              child.emitFrame({
                type: "stream_event",
                event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' } },
              });
              child.emitFrame({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
              child.emitFrame({ type: "stream_event", event: { type: "message_stop" } });
            } else {
              resumedTurns += 1;
              if (resumedTurns === 1) {
                child.emitFrame({
                  type: "system",
                  subtype: "init",
                  session_id: "sess-tool-1",
                  mcp_servers: [{ name: "opencodex", status: "connected" }],
                });
                child.emitFrame({
                  type: "stream_event",
                  event: { type: "content_block_delta", delta: { type: "text_delta", text: "README says hello." } },
                });
                child.emitFrame({
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  session_id: "sess-tool-1",
                  usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 800 },
                });
              } else {
                child.emitFrame({
                  type: "stream_event",
                  event: { type: "content_block_delta", delta: { type: "text_delta", text: "All done!" } },
                });
                child.emitFrame({
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  session_id: "sess-tool-1",
                  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 850 },
                });
              }
            }
          }
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }),
    );

    // Turn 1: model emits tool_use -> captured, interrupted, reaped, sessionId retained.
    const u1: OcxMessage = { role: "user", content: "Inspect README", timestamp: 1 };
    const e1 = await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { messages: [u1], tools },
    }));
    expect(e1.find(e => e.type === "tool_call_start")).toMatchObject({ id: "call_1", name: "read_file" });
    expect(e1.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
    expect(children[0]!.receivedFrames.some(
      f => f.type === "control_request" && (f.request as Record<string, unknown>).subtype === "interrupt",
    )).toBe(true);
    expect(children[0]!.killed).toBe(true);

    // Turn 2: client returns toolResult -> cold --resume=sess-tool-1 with ONLY TOOL RESULT delta!
    const a1: OcxMessage = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "README.md" } }],
      timestamp: 2,
    };
    const r1: OcxMessage = {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read_file",
      content: "# Hello World",
      isError: false,
      timestamp: 3,
    };
    const e2 = await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { messages: [u1, a1, r1], tools },
    }));
    expect(e2.find(e => e.type === "text_delta")).toMatchObject({ text: "README says hello." });
    expect(spawnedArgs).toHaveLength(2);
    expect(spawnedArgs[1]).toContain("--resume=sess-tool-1");
    const turn2User = children[1]!.receivedFrames.find(f => f.type === "user")!;
    expect(JSON.stringify(turn2User)).toContain("TOOL RESULT (call_id: call_1)");
    expect(JSON.stringify(turn2User)).toContain("# Hello World");
    expect(JSON.stringify(turn2User)).not.toContain("Inspect README");

    // Turn 3: follow-up user turn -> reuses LIVE resumed child directly (still only 2 spawns!).
    const a2: OcxMessage = { role: "assistant", content: [{ type: "text", text: "README says hello." }], timestamp: 4 };
    const u3: OcxMessage = { role: "user", content: "Thanks!", timestamp: 5 };
    const e3 = await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { messages: [u1, a1, r1, a2, u3], tools },
    }));
    expect(e3.find(e => e.type === "text_delta")).toMatchObject({ text: "All done!" });
    expect(spawnedArgs).toHaveLength(2);
    const turn3Users = children[1]!.receivedFrames.filter(f => f.type === "user");
    expect(turn3Users).toHaveLength(2);
    expect(JSON.stringify(turn3Users[1])).toContain("Thanks!");
    expect(JSON.stringify(turn3Users[1])).not.toContain("# Hello World");
  });

  test("compacted/edited history, tool isError flip, or model/system/tool changes cleanly retire old session", async () => {
    const scenarios: Array<{
      name: string;
      turn2: (u1: OcxMessage, a1: OcxMessage) => Partial<OcxParsedRequest>;
    }> = [
      {
        name: "compacted history",
        turn2: () => ({
          context: {
            systemPrompt: ["Sys A"],
            messages: [
              { role: "user", content: "[Compacted summary]", timestamp: 10 },
              { role: "user", content: "Continue", timestamp: 11 },
            ],
          },
        }),
      },
      {
        name: "edited earlier user message",
        turn2: (_u1, a1) => ({
          context: {
            systemPrompt: ["Sys A"],
            messages: [
              { role: "user", content: "Hello EDITED", timestamp: 1 },
              a1,
              { role: "user", content: "Next", timestamp: 3 },
            ],
          },
        }),
      },
      {
        name: "changed model to [1m]",
        turn2: (u1, a1) => ({
          modelId: "claude-sonnet-4-6[1m]",
          context: { systemPrompt: ["Sys A"], messages: [u1, a1, { role: "user", content: "Next", timestamp: 3 }] },
        }),
      },
      {
        name: "changed effort",
        turn2: (u1, a1) => ({
          options: { reasoning: "max" },
          context: { systemPrompt: ["Sys A"], messages: [u1, a1, { role: "user", content: "Next", timestamp: 3 }] },
        }),
      },
      {
        name: "changed system prompt",
        turn2: (u1, a1) => ({
          context: { systemPrompt: ["Sys B"], messages: [u1, a1, { role: "user", content: "Next", timestamp: 3 }] },
        }),
      },
      {
        name: "changed tool catalog",
        turn2: (u1, a1) => ({
          context: {
            systemPrompt: ["Sys A"],
            messages: [u1, a1, { role: "user", content: "Next", timestamp: 3 }],
            tools: [{ name: "ping", description: "Ping", parameters: { type: "object", properties: {} } }],
          },
        }),
      },
    ];

    for (const scenario of scenarios) {
      await clearClaudeCliSessionsForTests();
      const { owner } = makeOwner(`owner-${scenario.name}`);
      const spawnedArgs: string[][] = [];
      const promptDirs: string[] = [];
      const children: InteractiveChild[] = [];

      const adapter = createClaudeCliAdapter(
        makeProvider(),
        standardDeps((_file, args) => {
          spawnedArgs.push([...args]);
          promptDirs.push(dirname(args[args.indexOf("--system-prompt-file") + 1]!));
          const child = createInteractiveChild(frame => {
            if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
              child.emitFrame({
                type: "control_response",
                response: { subtype: "success", request_id: frame.request_id, response: {} },
              });
              return;
            }
            if (frame.type === "user") {
              const hasTools = args.includes("--mcp-config");
              child.emitFrame({
                type: "system",
                subtype: "init",
                session_id: `sess-${children.length}`,
                ...(hasTools ? { mcp_servers: [{ name: "opencodex", status: "connected" }] } : {}),
              });
              child.emitFrame({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } },
              });
              child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
            }
          });
          children.push(child);
          return child as unknown as ChildProcess;
        }),
      );

      const u1: OcxMessage = { role: "user", content: "Hello", timestamp: 1 };
      const a1: OcxMessage = { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 2 };
      await runTurn(adapter, makeParsed({
        _acpResumeOwner: owner,
        context: { systemPrompt: ["Sys A"], messages: [u1] },
      }));
      await runTurn(adapter, makeParsed({
        _acpResumeOwner: owner,
        ...scenario.turn2(u1, a1),
      }));

      expect(spawnedArgs).toHaveLength(2);
      expect(spawnedArgs[1]!.some(a => a.startsWith("--session-id="))).toBe(true);
      expect(spawnedArgs[1]!.some(a => a.startsWith("--resume="))).toBe(false);
      expect(children[0]!.killed).toBe(true);
      await waitForPendingClaudeRetirementsForTests();
      expect(existsSync(promptDirs[0]!)).toBe(false);
    }
  });

  test("toolResult isError change in history invalidates prefix and starts fresh", async () => {
    const { owner } = makeOwner("conv-iserror-check");
    const spawnedArgs: string[][] = [];
    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        spawnedArgs.push([...args]);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: `sess-${spawnedArgs.length}` });
            child.emitFrame({
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done" } },
            });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
          }
        });
        return child as unknown as ChildProcess;
      }),
    );

    const u1: OcxMessage = { role: "user", content: "Run", timestamp: 1 };
    const call: OcxMessage = {
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "exec", arguments: { cmd: "ls" } }],
      timestamp: 2,
    };
    const rOk: OcxMessage = { role: "toolResult", toolCallId: "c1", toolName: "exec", content: "ok", isError: false, timestamp: 3 };
    const rErr: OcxMessage = { role: "toolResult", toolCallId: "c1", toolName: "exec", content: "ok", isError: true, timestamp: 3 };
    const a2: OcxMessage = { role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: 4 };

    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner, context: { messages: [u1, call, rOk] } }));
    await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { messages: [u1, call, rErr, a2, { role: "user", content: "Next", timestamp: 5 }] },
    }));
    expect(spawnedArgs).toHaveLength(2);
    expect(spawnedArgs[1]!.some(a => a.startsWith("--session-id="))).toBe(true);
  });

  test("cold --resume failure before output falls back once to fresh persistent session", async () => {
    const { owner } = makeOwner("conv-resume-fallback");
    const spawnedArgs: string[][] = [];
    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        spawnedArgs.push([...args]);
        const isResume = args.some(a => a.startsWith("--resume="));
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            if (isResume) {
              child.closeChild(1);
              return;
            }
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: `sess-${spawnedArgs.length}` });
            child.emitFrame({
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: "Recovered" } },
            });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 4 } });
          }
        });
        return child as unknown as ChildProcess;
      }, { liveTtlMs: 20, resumeTtlMs: 5_000 }),
    );

    const u1: OcxMessage = { role: "user", content: "Hello", timestamp: 1 };
    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner, context: { messages: [u1] } }));
    await new Promise(resolve => setTimeout(resolve, 50));

    const a1: OcxMessage = { role: "assistant", content: [{ type: "text", text: "Recovered" }], timestamp: 2 };
    const u2: OcxMessage = { role: "user", content: "Follow-up", timestamp: 3 };
    const events2 = await runTurn(adapter, makeParsed({ _acpResumeOwner: owner, context: { messages: [u1, a1, u2] } }));
    expect(events2.find(e => e.type === "text_delta")).toMatchObject({ text: "Recovered" });
    expect(events2.at(-1)).toMatchObject({ type: "done" });
    expect(spawnedArgs).toHaveLength(3);
    expect(spawnedArgs[1]).toContain("--resume=sess-1");
    expect(spawnedArgs[2]!.some(a => a.startsWith("--session-id="))).toBe(true);
  });
});

describe("2. GOAT2 stream-json control protocol (can_use_tool, interrupt, keep_alive, hooks)", () => {
  test("unit: handleInboundControlRequest fails closed on built-in tools and unknown subtypes", () => {
    // Disallowed built-in tool -> deny
    expect(handleInboundControlRequest("r1", {
      subtype: "can_use_tool",
      tool_name: "Bash",
      tool_use_id: "tu_1",
      input: { command: "rm -rf /" },
    }, { activeTurn: true, allowedToolNames: new Set(["mcp__opencodex__read_file"]) })).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "r1",
        response: {
          behavior: "deny",
          message: "Built-in and undeclared tools are disabled in OpenCodex proxy sessions.",
          toolUseID: "tu_1",
        },
      },
    });

    // Exact isolated MCP tool during active turn -> allow
    expect(handleInboundControlRequest("r2", {
      subtype: "can_use_tool",
      tool_name: "mcp__opencodex__read_file",
      tool_use_id: "tu_2",
      input: { path: "a.txt" },
    }, { activeTurn: true, allowedToolNames: new Set(["mcp__opencodex__read_file"]) })).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "r2",
        response: {
          behavior: "allow",
          updatedInput: { path: "a.txt" },
          toolUseID: "tu_2",
        },
      },
    });

    // Exact isolated MCP tool while idle -> deny
    expect(handleInboundControlRequest("r3", {
      subtype: "can_use_tool",
      tool_name: "mcp__opencodex__read_file",
      tool_use_id: "tu_3",
      input: {},
    }, { activeTurn: false, allowedToolNames: new Set(["mcp__opencodex__read_file"]) })).toMatchObject({
      response: { subtype: "success", response: { behavior: "deny", toolUseID: "tu_3" } },
    });

    // hook_callback, mcp_message, ui_push, elicitation, unsupported
    expect(handleInboundControlRequest("r4", { subtype: "hook_callback", callback_id: "hk_1" }, { activeTurn: true }))
      .toMatchObject({ response: { subtype: "error", error: "No hook callback found for ID: hk_1" } });
    expect(handleInboundControlRequest("r5", { subtype: "mcp_message", server_name: "custom" }, { activeTurn: true }))
      .toMatchObject({ response: { subtype: "error", error: "SDK MCP server not found: custom" } });
    expect(handleInboundControlRequest("r6", { subtype: "ui_push" }, { activeTurn: true }))
      .toMatchObject({ response: { subtype: "success", response: {} } });
    expect(handleInboundControlRequest("r7", { subtype: "elicitation", mode: "form" }, { activeTurn: true }))
      .toMatchObject({ response: { subtype: "success", response: { action: "cancel" } } });
    expect(handleInboundControlRequest("r8", { subtype: "weird_future_req" }, { activeTurn: true }))
      .toMatchObject({ response: { subtype: "error", error: "Unsupported control request subtype: weird_future_req" } });
  });

  test("live turn answers inbound can_use_tool fail-closed, maps keep_alive/status/api_retry to heartbeats", async () => {
    const { owner } = makeOwner("conv-control-live");
    let childRef!: InteractiveChild;

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps(() => {
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: "sess-ctrl" });
            child.emitFrame({ type: "keep_alive" });
            child.emitFrame({ type: "system", subtype: "status", status: "compacting" });
            child.emitFrame({ type: "system", subtype: "api_retry", attempt: 1, retry_delay_ms: 500, error_status: 529 });
            child.emitFrame({
              type: "control_request",
              request_id: "cli_perm_1",
              request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tu_bash", input: { command: "id" } },
            });
            return;
          }
          if (frame.type === "control_response") {
            const resp = frame.response as Record<string, unknown>;
            if (resp.request_id === "cli_perm_1") {
              child.emitFrame({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "Denied safely" } },
              });
              child.emitFrame({
                type: "result",
                subtype: "success",
                is_error: false,
                usage: { input_tokens: 10, output_tokens: 3 },
              });
            }
          }
        });
        childRef = child;
        return child as unknown as ChildProcess;
      }),
    );

    const events = await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }));
    expect(events.filter(e => e.type === "heartbeat").length).toBeGreaterThanOrEqual(3);
    expect(events.find(e => e.type === "text_delta")).toMatchObject({ text: "Denied safely" });
    expect(events.at(-1)).toMatchObject({ type: "done" });

    const permReply = childRef.receivedFrames.find(
      f => f.type === "control_response" && (f.response as Record<string, unknown>).request_id === "cli_perm_1",
    );
    expect(permReply).toMatchObject({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "cli_perm_1",
        response: { behavior: "deny", toolUseID: "tu_bash" },
      },
    });
  });

  test("abort sends control_request interrupt (with cancel_queued when advertised) and retires session", async () => {
    const { owner } = makeOwner("conv-abort-int");
    const turnAbort = new AbortController();
    let childRef!: InteractiveChild;
    let promptDir = "";

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        promptDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request") {
            const req = frame.request as Record<string, unknown>;
            if (req.subtype === "initialize" || req.subtype === "interrupt") {
              child.emitFrame({
                type: "control_response",
                response: { subtype: "success", request_id: frame.request_id, response: {} },
              });
            }
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({
              type: "system",
              subtype: "init",
              session_id: "sess-abort-1",
              capabilities: ["interrupt_cancel_queued"],
            });
            setTimeout(() => turnAbort.abort(), 15);
          }
        });
        childRef = child;
        return child as unknown as ChildProcess;
      }),
    );

    const events = await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }), turnAbort.signal);
    expect(events.at(-1)).toMatchObject({ type: "error", retryable: false });
    const interruptReq = childRef.receivedFrames.find(
      f => f.type === "control_request" && (f.request as Record<string, unknown>).subtype === "interrupt",
    );
    expect(interruptReq).toMatchObject({
      type: "control_request",
      request: { subtype: "interrupt", cancel_queued: true },
    });
    expect(childRef.killed).toBe(true);
    expect(existsSync(promptDir)).toBe(false);
    expect(getClaudeCliSessionPoolSnapshotForTests().keptCount).toBe(0);
  });

  test("classifyClaudeInboundFrame parses control_response, control_cancel_request, and keep_alive", () => {
    expect(classifyClaudeInboundFrame({ type: "keep_alive" })).toEqual({ kind: "keep_alive" });
    expect(classifyClaudeInboundFrame({ type: "control_cancel_request", request_id: "req_9" }))
      .toEqual({ kind: "control_cancel_request", requestId: "req_9" });
    expect(classifyClaudeInboundFrame({
      type: "control_response",
      response: { subtype: "error", request_id: "req_2", error: "denied" },
    })).toEqual({ kind: "control_response", requestId: "req_2", ok: false, error: "denied" });
  });

  test("initialize timeout sends control_cancel_request and surfaces clean 502 error", async () => {
    const { owner } = makeOwner("conv-init-timeout");
    let childRef!: InteractiveChild;
    let sessionDir = "";

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        sessionDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(() => {
          // Intentionally never answer initialize to force timeout.
        });
        childRef = child;
        return child as unknown as ChildProcess;
      }, { initializeTimeoutMs: 30 }),
    );

    const events = await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }));
    expect(events.at(-1)).toMatchObject({ type: "error", status: 502, code: "protocol_error" });
    const initReq = childRef.receivedFrames.find(
      f => f.type === "control_request" && (f.request as Record<string, unknown>).subtype === "initialize",
    );
    expect(initReq).toBeDefined();
    const cancelReq = childRef.receivedFrames.find(f => f.type === "control_cancel_request");
    expect(cancelReq).toEqual({ type: "control_cancel_request", request_id: initReq!.request_id });
    expect(childRef.killed).toBe(true);
    expect(existsSync(sessionDir)).toBe(false);
  });

  test("early system/init arriving right after initialize still validates toolBridge before turn start", async () => {
    const { owner } = makeOwner("conv-early-init");
    const tools = [{
      name: "echo_tool",
      description: "Echo",
      parameters: { type: "object", properties: { msg: { type: "string" } } },
    }];

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps(() => {
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            // Emit system/init immediately alongside initialize response, before user frame.
            child.emitFrame({
              type: "system",
              subtype: "init",
              session_id: "sess-early-init",
              mcp_servers: [{ name: "opencodex", status: "connected" }],
            });
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: "Early init ok" } },
            });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 8, output_tokens: 3 } });
          }
        });
        return child as unknown as ChildProcess;
      }),
    );

    const events = await runTurn(adapter, makeParsed({
      _acpResumeOwner: owner,
      context: { messages: [{ role: "user", content: "Hi", timestamp: 1 }], tools },
    }));
    expect(events.find(e => e.type === "text_delta")).toMatchObject({ text: "Early init ok" });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
    expect(getClaudeCliSessionPoolSnapshotForTests().entries[0]?.sessionId).toBe("sess-early-init");
  });

  test("abort during initialize cancels immediately with control_cancel_request and cleans up", async () => {
    const { owner } = makeOwner("conv-abort-during-init");
    const abort = new AbortController();
    let childRef!: InteractiveChild;
    let sessionDir = "";

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        sessionDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            setTimeout(() => abort.abort(), 15);
          }
        });
        childRef = child;
        return child as unknown as ChildProcess;
      }, { initializeTimeoutMs: 30_000 }),
    );

    const started = Date.now();
    const events = await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }), abort.signal);
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(2_000);
    expect(events.at(-1)).toMatchObject({ type: "error", retryable: false });
    expect(childRef.receivedFrames.some(f => f.type === "control_cancel_request")).toBe(true);
    expect(childRef.receivedFrames.some(f => f.type === "user")).toBe(false);
    expect(childRef.killed).toBe(true);
    expect(existsSync(sessionDir)).toBe(false);
  });

  test("cold --resume result error falls back to fresh session, and dead live child falls back to --resume", async () => {
    const { owner } = makeOwner("conv-live-then-resume-fallback");
    const spawnedArgs: string[][] = [];
    const physicalSends: number[] = [];
    let spawnCount = 0;

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        spawnedArgs.push([...args]);
        const idx = ++spawnCount;
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            if (idx === 1) {
              const userCount = child.receivedFrames.filter(f => f.type === "user").length;
              if (userCount === 1) {
                child.emitFrame({ type: "system", subtype: "init", session_id: "sess-live-eof" });
                child.emitFrame({
                  type: "stream_event",
                  event: { type: "content_block_delta", delta: { type: "text_delta", text: "Turn 1 ok" } },
                });
                child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
              } else {
                // Live child dies on Turn 2 before emitting any output -> triggers cold --resume!
                child.closeChild(1);
              }
            } else if (idx === 2) {
              // Cold --resume returns CLI result error ("No conversation found") -> triggers fresh fallback!
              child.emitFrame({
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                result: "No conversation found with session ID: sess-live-eof",
              });
            } else {
              // Fresh persistent session succeeds!
              child.emitFrame({ type: "system", subtype: "init", session_id: "sess-fresh-recovered" });
              child.emitFrame({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "Fresh recovery ok" } },
              });
              child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 15, output_tokens: 4 } });
            }
          }
        });
        return child as unknown as ChildProcess;
      }),
    );

    const u1: OcxMessage = { role: "user", content: "One", timestamp: 1 };
    const a1: OcxMessage = { role: "assistant", content: [{ type: "text", text: "Turn 1 ok" }], timestamp: 2 };
    const u2: OcxMessage = { role: "user", content: "Two", timestamp: 3 };

    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner, context: { messages: [u1] } }));
    const events2: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed({ _acpResumeOwner: owner, context: { messages: [u1, a1, u2] } }),
      {
        ...makeIncoming(),
        onPhysicalSend: ({ ordinal }) => { physicalSends.push(ordinal); },
      },
      e => events2.push(e),
    );
    expect(events2.find(e => e.type === "text_delta")).toMatchObject({ text: "Fresh recovery ok" });
    expect(events2.at(-1)).toMatchObject({ type: "done" });
    expect(spawnedArgs).toHaveLength(3);
    expect(spawnedArgs[1]).toContain("--resume=sess-live-eof");
    expect(spawnedArgs[2]!.some(a => a.startsWith("--session-id="))).toBe(true);
    expect(physicalSends).toEqual([1, 2, 3]);
  });

  test("beforePhysicalSend throwing on live reuse releases live child and removes workspace", async () => {
    const { owner } = makeOwner("conv-before-send-throw");
    let childRef!: InteractiveChild;
    let sessionDir = "";

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        sessionDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: "sess-throw" });
            child.emitFrame({
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } },
            });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
          }
        });
        childRef = child;
        return child as unknown as ChildProcess;
      }),
    );

    const u1: OcxMessage = { role: "user", content: "Hi", timestamp: 1 };
    const a1: OcxMessage = { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 2 };
    const u2: OcxMessage = { role: "user", content: "Next", timestamp: 3 };
    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner, context: { messages: [u1] } }));
    expect(existsSync(sessionDir)).toBe(true);

    await expect(
      adapter.runTurn!(
        makeParsed({ _acpResumeOwner: owner, context: { messages: [u1, a1, u2] } }),
        {
          ...makeIncoming(),
          beforePhysicalSend: () => { throw new Error("fenced before send"); },
        },
        () => {},
      ),
    ).rejects.toThrow("fenced before send");

    expect(childRef.killed).toBe(true);
    expect(existsSync(sessionDir)).toBe(false);
    expect(getClaudeCliSessionPoolSnapshotForTests().keptCount).toBe(0);
  });

  test("failed --resume initialize does not burn sendBudget before fresh fallback", async () => {
    const { owner } = makeOwner("conv-resume-init-budget");
    const sendClasses: string[] = [];
    const ordinals: number[] = [];

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        const isResume = args.some(a => a.startsWith("--resume="));
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            if (isResume) {
              child.closeChild(1);
              return;
            }
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: isResume ? "sess-old" : "sess-new" });
            child.emitFrame({
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: "Budget intact" } },
            });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
          }
        });
        return child as unknown as ChildProcess;
      }, { liveTtlMs: 20, resumeTtlMs: 5_000 }),
    );

    const u1: OcxMessage = { role: "user", content: "One", timestamp: 1 };
    const a1: OcxMessage = { role: "assistant", content: [{ type: "text", text: "Budget intact" }], timestamp: 2 };
    const u2: OcxMessage = { role: "user", content: "Two", timestamp: 3 };
    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner, context: { messages: [u1] } }));
    await new Promise(resolve => setTimeout(resolve, 50));

    const events2: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed({ _acpResumeOwner: owner, context: { messages: [u1, a1, u2] } }),
      {
        ...makeIncoming(),
        sendBudget: {
          reserveDispatch: (intent: { sendClass: string }) => {
            sendClasses.push(intent.sendClass);
            return { allowed: true, permit: { sendClass: intent.sendClass, use: () => true, release: () => {} } };
          },
        } as unknown as NonNullable<ReturnType<typeof makeIncoming> & { sendBudget?: unknown }>["sendBudget"],
        onPhysicalSend: ({ ordinal }) => { ordinals.push(ordinal); },
      },
      e => events2.push(e),
    );
    expect(events2.at(-1)).toMatchObject({ type: "done" });
    expect(sendClasses).toEqual(["initial"]);
    expect(ordinals).toEqual([1]);
  });
});

describe("3. GOAT2 Claude 2.1.346+ parity: message-scoped cache_miss_cause, compact_boundary & launch settings", () => {
  test("exact port of goat2 cache_miss_tests.rs: message-scoped cache_miss_cause and compact_boundary invalidation", () => {
    const diag = createClaudeTurnDiagnosticsState();

    // 1. message_start id="one" with diagnostics.cache_miss_cause="messages_changed"
    observeClaudeDiagnosticsFrame({
      type: "stream_event",
      event: {
        type: "message_start",
        message: {
          id: "one",
          usage: { input_tokens: 20 },
          diagnostics: { cache_miss_cause: "messages_changed" },
        },
      },
    }, diag);
    expect(diag.cacheMissCause).toBe("messages_changed");

    // 2. message_delta preserves current message's cause
    observeClaudeDiagnosticsFrame({
      type: "stream_event",
      event: { type: "message_delta", usage: { output_tokens: 3 } },
    }, diag);
    expect(diag.cacheMissCause).toBe("messages_changed");

    // 3. message_start id="two" without diagnostics clears cause
    observeClaudeDiagnosticsFrame({
      type: "stream_event",
      event: { type: "message_start", message: { id: "two", usage: { input_tokens: 28 } } },
    }, diag);
    expect(diag.cacheMissCause).toBeUndefined();

    // 4. assistant id="two" supplies nested cache_miss_reason.type="tools_changed"
    observeClaudeDiagnosticsFrame({
      type: "assistant",
      message: {
        id: "two",
        usage: { input_tokens: 28 },
        diagnostics: { cache_miss_reason: { type: "tools_changed", cache_missed_input_tokens: 1200 } },
      },
    }, diag);
    expect(diag.cacheMissCause).toBe("tools_changed");

    // 5. assistant id="three" with arbitrary private string -> sanitized to "unknown"
    observeClaudeDiagnosticsFrame({
      type: "assistant",
      message: {
        id: "three",
        usage: { input_tokens: 31 },
        diagnostics: { cache_miss_reason: "arbitrary private data" },
      },
    }, diag);
    expect(diag.cacheMissCause).toBe("unknown");

    // 6. Late assistant id="one" (already measured) must NOT overwrite "unknown"
    observeClaudeDiagnosticsFrame({
      type: "assistant",
      message: {
        id: "one",
        usage: { input_tokens: 20 },
        diagnostics: { cache_miss_cause: "messages_changed" },
      },
    }, diag);
    expect(diag.cacheMissCause).toBe("unknown");

    // 7. compact_boundary invalidates active message; late assistant for same id cannot recover cause
    const compactDiag = createClaudeTurnDiagnosticsState();
    observeClaudeDiagnosticsFrame({
      type: "stream_event",
      event: { type: "message_start", message: { id: "one", usage: { input_tokens: 20 } } },
    }, compactDiag);
    observeClaudeDiagnosticsFrame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { pre_tokens: 150000, post_tokens: 8 },
    }, compactDiag);
    observeClaudeDiagnosticsFrame({
      type: "assistant",
      message: {
        id: "one",
        usage: { input_tokens: 20 },
        diagnostics: { cache_miss_cause: "messages_changed" },
      },
    }, compactDiag);
    expect(compactDiag.cacheMissCause).toBeUndefined();
    expect(compactDiag.compactionPostTokens).toBe(8);
    expect(attachClaudeUsageDiagnostics(undefined, compactDiag)).toEqual({
      inputTokens: 8,
      outputTokens: 0,
      totalTokens: 8,
      contextTotalTokens: 8,
    });

    // Synthetic frames are always ignored by telemetry parser
    expect(parseClaudeCacheMissTelemetry({
      model: "<synthetic>",
      diagnostics: { cache_miss_cause: "messages_changed" },
    })).toBeUndefined();
  });

  test("end-to-end persistent turn propagates cache_miss_cause and cache tokens on terminal OcxUsage", async () => {
    const { owner } = makeOwner("conv-cache-miss-e2e");
    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps(() => {
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: "sess-diag" });
            child.emitFrame({
              type: "stream_event",
              event: {
                type: "message_start",
                message: {
                  id: "m_1",
                  usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 50 },
                  diagnostics: { cache_miss_reason: { type: "system_prompt_changed", cache_missed_input_tokens: 400 } },
                },
              },
            });
            child.emitFrame({
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
            });
            child.emitFrame({
              type: "result",
              subtype: "success",
              is_error: false,
              usage: { input_tokens: 100, output_tokens: 12, cache_creation_input_tokens: 400, cache_read_input_tokens: 50 },
            });
          }
        });
        return child as unknown as ChildProcess;
      }),
    );

    const events = await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }));
    expect(events.at(-1)).toMatchObject({
      type: "done",
      usage: {
        inputTokens: 550,
        outputTokens: 12,
        cachedInputTokens: 50,
        cacheReadInputTokens: 50,
        cacheCreationInputTokens: 400,
        rawUsage: { cache_miss_cause: "system_prompt_changed" },
      },
    });
  });

  test("CLAUDE_CODE_AUTO_COMPACT_WINDOW validation, env forwarding, thinking options and [1m] suffix", () => {
    expect(parseValidAutoCompactWindow("200000")).toBe(200_000);
    expect(parseValidAutoCompactWindow("250k")).toBe(250_000);
    expect(parseValidAutoCompactWindow("1m")).toBe(1_000_000);
    expect(parseValidAutoCompactWindow("1M")).toBe(1_000_000);
    expect(parseValidAutoCompactWindow("99999")).toBeUndefined();
    expect(parseValidAutoCompactWindow("1000001")).toBeUndefined();
    expect(parseValidAutoCompactWindow("0200000")).toBeUndefined();
    expect(parseValidAutoCompactWindow("-200000")).toBeUndefined();
    expect(parseValidAutoCompactWindow("abc")).toBeUndefined();

    const prev = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "300k";
    try {
      const env = buildChildEnv(CLAUDE_CLI_PROFILE, "");
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("300000");

      const args = buildArgs(
        CLAUDE_CLI_PROFILE,
        makeParsed({
          modelId: "claude-opus-4-6[1m]",
          options: { reasoning: "xhigh", thinkingEnabled: false, hideThinkingSummary: true },
        }),
        makeProvider(),
        "/tmp/prompt.txt",
        { persistent: true, sessionId: "sess-1" },
      );
      expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-4-6[1m]");
      expect(args[args.indexOf("--effort") + 1]).toBe("xhigh");
      expect(args[args.indexOf("--thinking-display") + 1]).toBe("omitted");
      expect(args).toContain("--session-id=sess-1");
      expect(args).not.toContain("--no-session-persistence");
      const settingsRaw = args[args.indexOf("--settings") + 1]!;
      expect(JSON.parse(settingsRaw)).toEqual({
        alwaysThinkingEnabled: false,
        autoCompactWindow: 300_000,
        env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" },
      });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
      else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = prev;
    }
  });

  test("rate_limit_event resetsAt on persistent turn records cooldown refusal via onCliOutputError", async () => {
    const { owner } = makeOwner("conv-rate-limit");
    const recorded: Array<{ message: string; resetAt?: number }> = [];
    const futureEpochSec = Math.floor(Date.now() / 1000) + 1800;

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps(() => {
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({
              type: "rate_limit_event",
              rate_limit_info: { status: "rejected", resetsAt: futureEpochSec },
            });
            child.emitFrame({
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              result: "You've hit your usage limit.",
            });
          }
        });
        return child as unknown as ChildProcess;
      }, {
        usageRefusal: (message, resetAt) => {
          recorded.push({ message, resetAt });
        },
      }),
    );

    const events = await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }));
    expect(events.at(-1)).toMatchObject({ type: "error", status: 429, retryable: false });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.resetAt).toBe(futureEpochSec * 1000);
  });
});

describe("4. Lifecycle cleanup: optional shutdown hooks, owner abort & process registry", () => {
  test("runOptionalShutdownHooks terminates retained live children and deletes staged directories", async () => {
    const { owner } = makeOwner("conv-shutdown-1");
    let childRef!: InteractiveChild;
    let sessionDir = "";

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        sessionDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: "sess-shut" });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
          }
        });
        childRef = child;
        return child as unknown as ChildProcess;
      }),
    );

    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }));
    expect(getClaudeCliSessionPoolSnapshotForTests().liveCount).toBe(1);
    expect(existsSync(sessionDir)).toBe(true);

    const ok = await runOptionalShutdownHooks();
    expect(ok).toBe(true);
    expect(childRef.killed).toBe(true);
    expect(existsSync(sessionDir)).toBe(false);
    expect(getClaudeCliSessionPoolSnapshotForTests().keptCount).toBe(0);
  });

  test("owner lifetime signal abort immediately retires its retained sessions", async () => {
    const { owner, controller } = makeOwner("conv-owner-abort");
    let childRef!: InteractiveChild;
    let sessionDir = "";

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        sessionDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: "sess-owner-abort" });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
          }
        });
        childRef = child;
        return child as unknown as ChildProcess;
      }),
    );

    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner }));
    expect(getClaudeCliSessionPoolSnapshotForTests().liveCount).toBe(1);
    controller.abort();
    await waitForPendingClaudeRetirementsForTests();
    expect(childRef.killed).toBe(true);
    expect(existsSync(sessionDir)).toBe(false);
    expect(getClaudeCliSessionPoolSnapshotForTests().keptCount).toBe(0);
  });

  test("maxLiveSessions cap evicts oldest live child while keeping it resumable via --resume", async () => {
    const { owner: owner1 } = makeOwner("cap-owner-1");
    const { owner: owner2 } = makeOwner("cap-owner-2");
    const children: InteractiveChild[] = [];

    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps(() => {
        const idx = children.length + 1;
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: `sess-cap-${idx}` });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
          }
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }, { maxLiveSessions: 1, maxKeptSessions: 4 }),
    );

    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner1 }));
    await runTurn(adapter, makeParsed({ _acpResumeOwner: owner2 }));

    const snap = getClaudeCliSessionPoolSnapshotForTests();
    expect(snap.keptCount).toBe(2);
    expect(snap.liveCount).toBe(1);
    expect(children[0]!.killed).toBe(true);
    expect(children[1]!.killed).toBe(false);
  });

  test("process registry tracks child PIDs and untracks immediately on leader exit", () => {
    const killedPids: number[] = [];
    const reg = createClaudeProcessRegistry(pid => killedPids.push(pid));
    const childA = new EventEmitter() as EventEmitter & { pid: number };
    childA.pid = 9001;
    const childB = new EventEmitter() as EventEmitter & { pid: number };
    childB.pid = 9002;

    trackClaudeChild(childA, reg);
    trackClaudeChild(childB, reg);
    expect(reg.size()).toBe(2);

    childA.emit("exit");
    expect(reg.size()).toBe(1);

    reg.killAll();
    expect(killedPids).toEqual([9002]);
  });

  test("PR #9702 review fixes: MCP_CONNECTION_NONBLOCKING, async ENOENT, block ordering, compact_boundary reset & late-close cleanup", async () => {
    // 1. MCP_CONNECTION_NONBLOCKING explicit 0/1/unset on cold resume vs stateless
    const prevMcp = process.env.MCP_CONNECTION_NONBLOCKING;
    try {
      delete process.env.MCP_CONNECTION_NONBLOCKING;
      expect(buildChildEnv(CLAUDE_CLI_PROFILE, "", { resume: true }).MCP_CONNECTION_NONBLOCKING).toBe("0");
      expect("MCP_CONNECTION_NONBLOCKING" in buildChildEnv(CLAUDE_CLI_PROFILE, "")).toBe(false);
      process.env.MCP_CONNECTION_NONBLOCKING = "0";
      expect(buildChildEnv(CLAUDE_CLI_PROFILE, "", { resume: true }).MCP_CONNECTION_NONBLOCKING).toBe("0");
      process.env.MCP_CONNECTION_NONBLOCKING = "1";
      expect(buildChildEnv(CLAUDE_CLI_PROFILE, "", { resume: true }).MCP_CONNECTION_NONBLOCKING).toBe("1");
    } finally {
      if (prevMcp === undefined) delete process.env.MCP_CONNECTION_NONBLOCKING;
      else process.env.MCP_CONNECTION_NONBLOCKING = prevMcp;
    }

    // 2. Assistant text + toolCall ordering changes canonical prefix hash
    const msgTextFirst: OcxMessage = {
      role: "assistant",
      content: [
        { type: "text", text: "Checking" },
        { type: "toolCall", id: "c1", name: "read", arguments: { a: 1 } },
      ],
      timestamp: 0,
    };
    const msgToolFirst: OcxMessage = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "c1", name: "read", arguments: { a: 1 } },
        { type: "text", text: "Checking" },
      ],
      timestamp: 0,
    };
    const msgFragmentedText: OcxMessage = {
      role: "assistant",
      content: [
        { type: "text", text: "Check" },
        { type: "text", text: "ing" },
        { type: "thinking", thinking: "internal" },
        { type: "toolCall", id: "c1", name: "read", arguments: { a: 1 } },
      ],
      timestamp: 0,
    };
    expect(hashCanonicalClaudeMessage(msgTextFirst)).not.toBe(hashCanonicalClaudeMessage(msgToolFirst));
    expect(hashCanonicalClaudeMessage(msgTextFirst)).toBe(hashCanonicalClaudeMessage(msgFragmentedText));

    // 3. Second compact_boundary omitting post_tokens clears prior checkpoint
    const diag = createClaudeTurnDiagnosticsState();
    observeClaudeDiagnosticsFrame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { post_tokens: 8 },
    }, diag);
    expect(diag.compactedUsageActive).toBe(true);
    observeClaudeDiagnosticsFrame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: {},
    }, diag);
    expect(diag.compactedUsageActive).toBe(false);
    expect(diag.compactionPostTokens).toBeUndefined();
    expect(attachClaudeUsageDiagnostics({ inputTokens: 120, outputTokens: 20, totalTokens: 140 }, diag))
      .toEqual({ inputTokens: 120, outputTokens: 20, totalTokens: 140 });

    // 4. Async ENOENT spawn error during initialize preserves 500 cli_spawn_failed without fresh retry
    const { owner: spawnOwner } = makeOwner("conv-async-enoent");
    let spawnAttempts = 0;
    const enoentAdapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps(() => {
        spawnAttempts += 1;
        const child = createInteractiveChild(() => {});
        (child as unknown as { pid?: number }).pid = undefined;
        queueMicrotask(() => {
          const err = Object.assign(new Error("spawn /usr/local/bin/claude ENOENT"), { code: "ENOENT" });
          child.emit("error", err);
        });
        return child as unknown as ChildProcess;
      }),
    );
    const enoentEvents = await runTurn(enoentAdapter, makeParsed({ _acpResumeOwner: spawnOwner }));
    expect(spawnAttempts).toBe(1);
    expect(enoentEvents.at(-1)).toMatchObject({ type: "error", status: 500, code: "cli_spawn_failed" });

    // 5. Pending owner-abort retirement is drained by runOptionalShutdownHooks; late-closing child cleans workspace
    const { owner: lateOwner, controller: lateCtrl } = makeOwner("conv-late-close");
    let slowChild!: InteractiveChild;
    let slowDir = "";
    const slowAdapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        slowDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: "sess-late-close" });
            child.emitFrame({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
          }
        }, { autoCloseOnKill: false });
        slowChild = child;
        return child as unknown as ChildProcess;
      }, { killGraceMs: 10, reapTimeoutMs: 25 }),
    );
    await runTurn(slowAdapter, makeParsed({ _acpResumeOwner: lateOwner }));
    expect(existsSync(slowDir)).toBe(true);
    // Abort owner right before shutdown hook; shutdown must drain the in-flight retirement.
    lateCtrl.abort();
    await runOptionalShutdownHooks();
    // Child still hasn't closed yet -> workspace must stay intact until confirmed close.
    expect(existsSync(slowDir)).toBe(true);
    // Now late close arrives -> scheduled cleanup removes the workspace directory.
    slowChild.closeChild(0);
    for (let i = 0; i < 40 && existsSync(slowDir); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(existsSync(slowDir)).toBe(false);
  });
});

describe("structured-output persistent session retention", () => {
  const structuredRequest = (owner: ReturnType<typeof makeOwner>["owner"]): OcxParsedRequest => makeParsed({
    _acpResumeOwner: owner,
    options: { textFormat: { type: "json_schema", name: "answer", schema: {
      type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false,
    } } },
  });

  function structuredAdapter(
    ownerKey: string,
    output: string,
    children: InteractiveChild[],
    resultFields: Record<string, unknown> = {},
  ): ReturnType<typeof createClaudeCliAdapter> {
    return createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, _args) => {
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: `sess-${ownerKey}` });
            child.emitFrame({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: output } } });
            child.emitFrame({
              type: "result", subtype: "success", is_error: false, ...resultFields,
              session_id: `sess-${ownerKey}`, usage: { input_tokens: 4, output_tokens: 2 },
            });
          }
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }),
    );
  }

  test("a non-conforming final answer releases the child and does not keep a session checkpoint", async () => {
    const { owner } = makeOwner("conv-structured-bad");
    const children: InteractiveChild[] = [];
    const adapter = structuredAdapter("conv-structured-bad", '{"answer":42}', children);
    const events = await runTurn(adapter, structuredRequest(owner));

    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
    expect(children[0]!.killed).toBe(true);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 0, liveCount: 0 });
  });

  test("a conforming structured completion remains reusable on the same session", async () => {
    const { owner } = makeOwner("conv-structured-ok");
    const children: InteractiveChild[] = [];
    const adapter = structuredAdapter("conv-structured-ok", '{"answer":"ok"}', children);
    const events = await runTurn(adapter, structuredRequest(owner));

    expect(events.filter(event => event.type === "text_delta")).toEqual([{ type: "text_delta", text: '{"answer":"ok"}' }]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
    expect(children[0]!.killed).toBe(false);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 1, liveCount: 1 });
  });

  test("a truncated structured turn releases the child and does not keep a withheld checkpoint", async () => {
    const { owner } = makeOwner("conv-structured-truncated");
    const children: InteractiveChild[] = [];
    const adapter = structuredAdapter("conv-structured-truncated", '{"answer":"partial"}', children, { stop_reason: "max_tokens" });
    const events = await runTurn(adapter, structuredRequest(owner));

    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "max_tokens" });
    expect(children[0]!.killed).toBe(true);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 0, liveCount: 0 });
  });

  test("overflow before a parked tool call retains no session or workspace", async () => {
    const { owner } = makeOwner("conv-structured-overflow-tool");
    const children: InteractiveChild[] = [];
    let workspaceDir = "";
    const overflowText = "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes + 1);
    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        workspaceDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type !== "user") return;
          child.emitFrame({
            type: "system", subtype: "init", session_id: "sess-overflow-tool",
            mcp_servers: [{ name: "opencodex", status: "connected" }],
          });
          child.emitFrame({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: overflowText } } });
          child.emitFrame({
            type: "stream_event",
            event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_overflow", name: "mcp__opencodex__read_file" } },
          });
          child.emitFrame({
            type: "stream_event",
            event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' } },
          });
          child.emitFrame({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
          child.emitFrame({ type: "stream_event", event: { type: "message_stop" } });
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }),
    );
    const request = makeParsed({
      _acpResumeOwner: owner,
      options: { textFormat: { type: "json_schema", name: "answer", schema: {
        type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false,
      } } },
      context: {
        messages: [{ role: "user", content: "Read the file and answer.", timestamp: 0 }],
        tools: [{ name: "read_file", description: "Read a file", parameters: {
          type: "object", properties: { path: { type: "string" } }, required: ["path"],
        } }],
      },
    });
    const events = await runTurn(adapter, request);

    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({
      type: "tool_call_start", id: "call_overflow", name: "read_file",
    });
    expect(events.some(event => event.type === "done")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
    expect(children[0]!.killed).toBe(true);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 0, liveCount: 0 });
    await waitForPendingClaudeRetirementsForTests();
    expect(existsSync(workspaceDir)).toBe(false);
  });
});
