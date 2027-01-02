import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { spawn as realSpawn, type ChildProcess } from "node:child_process";
import {
  buildArgs,
  buildChildEnv,
  CLAUDE_CLI_QUIET_ENV,
  createClaudeCliAdapter,
  findClaudeCliBinary,
  withClaudeLoginHint,
} from "../../src/adapters/claude-cli/adapter";
import { CLAUDE_CLI_PROFILE, clearClaudeCliBinaryCache } from "../../src/adapters/claude-cli/profiles";
import { buildStableClaudeConversationInput } from "../../src/adapters/claude-cli/stable-replay";
import {
  checkClaudeUsageAdmission,
  containsClaudeResetClock,
  parseClaudeReset,
  recordClaudeUsageRefusal,
} from "../../src/adapters/claude-cli/usage-admission";
import { whichFromPath } from "../../src/adapters/coding-agent/profile";
import {
  imagePart,
  mapStreamMessageToEvents,
  type StreamParseState,
} from "../../src/adapters/coding-agent/protocol";
import type { AdapterEvent, OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const enc = new TextEncoder();
const tempDirs: string[] = [];

beforeEach(() => clearClaudeCliBinaryCache());
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface FakeChild extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  killed: boolean;
  exitCode: number | null;
  kill: (signal?: string) => boolean;
  written: string[];
  signals: string[];
}

function fakeChild(
  stdout: Uint8Array[],
  opts: { stderr?: string | string[]; exitCode?: number; emitClose?: boolean } = {},
): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = Readable.from(stdout);
  const stderrParts = Array.isArray(opts.stderr) ? opts.stderr : opts.stderr ? [opts.stderr] : [];
  child.stderr = Readable.from(stderrParts.map(s => enc.encode(s)));
  child.written = [];
  child.signals = [];
  child.stdin = new Writable({ write(chunk, _enc, cb) { child.written.push(String(chunk)); cb(); } });
  child.killed = false;
  child.exitCode = null;
  child.kill = (sig?: string) => {
    child.killed = true;
    child.signals.push(sig ?? "SIGTERM");
    return true;
  };
  if (opts.emitClose !== false) {
    setTimeout(() => {
      child.exitCode = opts.exitCode ?? 0;
      child.emit("close", opts.exitCode ?? 0);
    }, 3);
  }
  return child;
}

function provider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "claude-cli",
    baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    ...overrides,
  } as OcxProviderConfig;
}

function parsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "claude-sonnet-5-5",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    ...overrides,
  } as OcxParsedRequest;
}

function incoming(abortSignal?: AbortSignal) {
  return {
    headers: new Headers(),
    translatorBudget: createTestTranslatorBudget(),
    ...(abortSignal ? { abortSignal } : {}),
  };
}

async function run(
  adapter: ReturnType<typeof createClaudeCliAdapter>,
  req: OcxParsedRequest,
  abortSignal?: AbortSignal,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  await adapter.runTurn!(req, incoming(abortSignal), e => events.push(e));
  return events;
}

describe("1. Host/IDE environment isolation & quiet flags", () => {
  test("drops all host session, IDE, SDK, agent-host, T3CODE, Codex, and Node/Electron debug variables", () => {
    const poisoned: Record<string, string> = {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "sess-123",
      CLAUDE_CODE_HOST_SESSION_ID: "host-123",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_SESSION_ATTENDED: "1",
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/msg.sock",
      CLAUDE_CODE_MESSAGING_TOKEN: "tok",
      CLAUDE_CODE_EXECPATH: "/fake/claude",
      CLAUDE_CODE_DESKTOP_APP_VERSION: "1.0.0",
      CLAUDE_EFFORT: "max",
      CLAUDE_CODE_EFFORT_LEVEL: "max",
      CLAUDE_PID: "99999",
      CLAUDE_AGENT_SDK_VERSION: "0.3.276",
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: "--inspect=9229",
      DEBUG: "*",
      HOST_AGENT_THREAD_ID: "thr_abc",
      HOST_AGENT_API_TOKEN: "secret",
      T3CODE_SESSION: "t3_1",
      CODEX_THREAD_ID: "codex_1",
      CODEX_SESSION_ID: "codex_sess",
      CODEX_TOOL_CALL_ID: "call_1",
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:10100",
      ANTHROPIC_API_KEY: "sk-ant-leaked",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-leaked",
    };
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(poisoned)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const env = buildChildEnv(CLAUDE_CLI_PROFILE, "sk-ant-row-ignored");
      for (const key of Object.keys(poisoned)) {
        expect(key in env).toBe(false);
      }
      expect(CLAUDE_CLI_QUIET_ENV.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
      expect(CLAUDE_CLI_QUIET_ENV.DISABLE_INSTALLATION_CHECKS).toBe("1");
      expect(CLAUDE_CLI_QUIET_ENV.CLAUDE_CODE_DISABLE_TERMINAL_TITLE).toBe("1");
      expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
      expect(env.DISABLE_INSTALLATION_CHECKS).toBe("1");
      expect(env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE).toBe("1");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("2. Stream-JSON protocol handling", () => {
  test("suppresses <synthetic> assistant error frames so error banners never leak as text_delta", () => {
    const state: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    const synthetic = mapStreamMessageToEvents({
      type: "assistant",
      error: "rate_limit",
      message: {
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: "You've hit your limit · resets 3pm (UTC)" }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }, state);
    expect(synthetic).toEqual([]);

    const result = mapStreamMessageToEvents({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "You've hit your limit · resets 3pm (UTC)",
    }, state);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "rate_limit_exceeded",
      retryable: false,
    });
  });

  test("ignores subagent frames carrying non-null parent_tool_use_id", () => {
    const state: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    expect(mapStreamMessageToEvents({
      type: "stream_event",
      parent_tool_use_id: "toolu_subagent_1",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "subagent chatter" } },
    }, state)).toEqual([]);
    expect(mapStreamMessageToEvents({
      type: "assistant",
      parent_tool_use_id: "toolu_subagent_1",
      message: { role: "assistant", content: [{ type: "text", text: "subagent summary" }] },
    }, state)).toEqual([]);
    expect(state.sawPartialText).toBe(false);
  });

  test("maps keep_alive frames to heartbeat and ignores control frames without error", () => {
    const state: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    expect(mapStreamMessageToEvents({ type: "keep_alive" }, state)).toEqual([{ type: "heartbeat" }]);
    expect(mapStreamMessageToEvents({ type: "control_request", request_id: "req_1", request: { subtype: "can_use_tool" } }, state)).toEqual([]);
    expect(mapStreamMessageToEvents({ type: "control_response", response: { subtype: "success", request_id: "req_1" } }, state)).toEqual([]);
    expect(mapStreamMessageToEvents({ type: "control_cancel_request", request_id: "req_1" }, state)).toEqual([]);
  });

  test("treats non-success result subtypes and fatal terminal_reason as errors, skipping [ede_diagnostic]", () => {
    const s1: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    const r1 = mapStreamMessageToEvents({
      type: "result",
      subtype: "error_max_turns",
      errors: ["[ede_diagnostic] internal trace", "Reached maximum number of turns (5)"],
    }, s1);
    expect(r1[0]).toMatchObject({ type: "error", message: "Reached maximum number of turns (5)" });
    expect(s1.sawTerminalResult).toBe(false);

    const s2: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    const r2 = mapStreamMessageToEvents({
      type: "result",
      subtype: "success",
      is_error: false,
      terminal_reason: "turn_setup_failed",
      result: "Organization policy blocked launch",
    }, s2);
    expect(r2[0]).toMatchObject({ type: "error", message: "Organization policy blocked launch" });
    expect(s2.sawTerminalResult).toBe(false);

    const s3: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    const r3 = mapStreamMessageToEvents({
      type: "result",
      subtype: "success",
      is_error: true,
      terminal_reason: "prompt_too_long",
      result: "Prompt is too long",
    }, s3);
    expect(r3[0]).toMatchObject({
      type: "error",
      status: 400,
      errorType: "invalid_request_error",
      code: "context_length_exceeded",
      retryable: false,
    });
  });

  test("classifies Anthropic 529 overloaded, 413 prompt-too-long, and Failed to authenticate", () => {
    const mk = (frame: Record<string, unknown>) =>
      mapStreamMessageToEvents(frame, { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false })[0];

    expect(mk({
      type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "API Error: 529 overloaded_error",
    })).toMatchObject({ status: 503, errorType: "server_error", code: "server_is_overloaded", retryable: true });

    expect(mk({
      type: "result", subtype: "success", is_error: false, api_error_status: 529,
    })).toMatchObject({ type: "error", status: 503, code: "server_is_overloaded", retryable: true });

    expect(mk({
      type: "result", subtype: "success", is_error: true, api_error_status: 413, api_error_type: "request_too_large", result: "Input is too long for requested model",
    })).toMatchObject({ status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false });

    const authEvent = mk({
      type: "result", subtype: "success", is_error: true, result: "Failed to authenticate: your claude.ai login expired.",
    });
    expect(authEvent).toMatchObject({ status: 401, errorType: "authentication_error", code: "invalid_api_key", retryable: false });

    const hinted: AdapterEvent[] = [];
    withClaudeLoginHint(e => hinted.push(e))(authEvent!);
    expect(hinted[0]).toMatchObject({ status: 401, code: "claude_cli_not_logged_in" });
  });

  test("preserves refusal as non-retryable incomplete(content_filter) and max_tokens stopReason on non-error results", () => {
    const sRefusal: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    mapStreamMessageToEvents({
      type: "stream_event",
      event: { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 4 } },
    }, sRefusal);
    const refusalEvents = mapStreamMessageToEvents({
      type: "result",
      subtype: "success",
      is_error: false,
      stop_reason: "refusal",
      usage: { input_tokens: 10, output_tokens: 4 },
    }, sRefusal);
    expect(refusalEvents).toEqual([{
      type: "incomplete",
      reason: "content_filter",
      retryable: false,
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
    }]);

    const sMax: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    mapStreamMessageToEvents({
      type: "stream_event",
      event: { type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 1 } } },
    }, sMax);
    mapStreamMessageToEvents({
      type: "stream_event",
      event: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 100 } },
    }, sMax);
    const maxEvents = mapStreamMessageToEvents({
      type: "result",
      subtype: "success",
      is_error: false,
    }, sMax);
    expect(maxEvents).toEqual([{
      type: "done",
      stopReason: "max_tokens",
      usage: { inputTokens: 20, outputTokens: 100, totalTokens: 120 },
    }]);
  });

  test("rate_limit_event(rejected) classifies the turn as 429 and records exact resetsAt cooldown", async () => {
    const now = Date.UTC(2026, 9, 8, 12, 0);
    const resetEpochSec = Math.floor(Date.UTC(2026, 9, 12, 15, 0) / 1000);
    const statePath = join(makeTempDir("ocx-rl-event-"), "claude-usage-admission.json");
    const identity = () => ({ key: "rl-test-id", access: "tok" });
    const stdout = [
      enc.encode(JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: resetEpochSec,
          rateLimitType: "seven_day",
          isUsingOverage: false,
        },
      }) + "\n"),
      enc.encode(JSON.stringify({
        type: "assistant",
        error: "rate_limit",
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "You're out of extra usage" }] },
      }) + "\n"),
      enc.encode(JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "You're out of extra usage",
      }) + "\n"),
    ];
    const writes: Promise<void>[] = [];
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => ({ state: "available", checkedAt: now }),
      usageRefusal: (msg, resetAtMs) => {
        writes.push(recordClaudeUsageRefusal(msg, { now: () => now, identity, statePath }, resetAtMs));
      },
      which: () => "/usr/bin/claude",
      spawn: () => fakeChild(stdout, { exitCode: 1 }) as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    await Promise.all(writes);
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events).toEqual([expect.objectContaining({
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "rate_limit_exceeded",
      retryable: false,
    })]);
    expect(JSON.parse(readFileSync(statePath, "utf8")).refusalUntil).toBe(resetEpochSec * 1000);
    const admission = await checkClaudeUsageAdmission("claude-sonnet-5-5", {
      now: () => now,
      identity,
      probe: async () => ({ updatedAt: now, fiveHourPercent: 5, weeklyPercent: 5 }),
      statePath,
    });
    expect(admission).toMatchObject({ state: "exhausted", resetAt: resetEpochSec * 1000 });
  });

  test("text-only Claude subscription exhaustion result classifies as non-retryable 429 without breaking Qoder", async () => {
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      usageRefusal: () => {},
      which: () => "/usr/bin/claude",
      spawn: () => fakeChild([
        enc.encode(JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: true,
          result: "You've hit your limit · resets 3pm (UTC)",
        }) + "\n"),
      ], { exitCode: 1 }) as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    expect(events).toEqual([expect.objectContaining({
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "rate_limit_exceeded",
      retryable: false,
    })]);
  });
});

describe("3. Weekly/monthly/extra-usage reset parsing", () => {
  const now = Date.UTC(2026, 9, 8, 12, 0); // Oct 8, 2026 12:00 UTC

  test("parses >24h weekly and cross-year date+time resets and date-only resets", () => {
    expect(parseClaudeReset("You've hit your limit · resets Oct 12, 3pm (UTC)", now))
      .toBe(Date.UTC(2026, 9, 12, 15, 0));
    expect(parseClaudeReset("You've hit your weekly limit · resets Oct 12 at 3:30pm (UTC)", now))
      .toBe(Date.UTC(2026, 9, 12, 15, 30));
    expect(parseClaudeReset("You've reached your weekly limit · resets Oct 12, 9am (Asia/Seoul)", now))
      .toBe(Date.UTC(2026, 9, 12, 0, 0));
    expect(parseClaudeReset("You're out of extra usage · resets Oct 15 (UTC)", now))
      .toBe(Date.UTC(2026, 9, 15, 0, 0));
    expect(parseClaudeReset("You're out of usage credits · resets 4pm (UTC)", now))
      .toBe(Date.UTC(2026, 9, 8, 16, 0));
    const decNow = Date.UTC(2026, 11, 28, 12, 0); // Dec 28, 2026
    expect(parseClaudeReset("You've hit your monthly spend limit · resets Jan 1, 2027, 12am (UTC)", decNow))
      .toBe(Date.UTC(2027, 0, 1, 0, 0));
    expect(parseClaudeReset("You've hit your limit · resets Jan 2 at 3pm (UTC)", decNow))
      .toBe(Date.UTC(2027, 0, 2, 15, 0));
  });

  test("anti-forgery containsClaudeResetClock detects date+time and date-only phrases in model IDs", () => {
    expect(containsClaudeResetClock("claude-x resets Oct 12, 3pm (UTC)")).toBe(true);
    expect(containsClaudeResetClock("claude-x resets Oct 12 at 3:30pm (Asia/Seoul)")).toBe(true);
    expect(containsClaudeResetClock("claude-x resets Jan 1, 2027 (UTC)")).toBe(true);
    expect(containsClaudeResetClock("claude-sonnet-5-5[1m]")).toBe(false);
  });
});

describe("4. [1m] model suffix handling for context window & reasoning effort", () => {
  test("resolves [1m] model context window to 1M tokens so projected history is not truncated at 200k chars", async () => {
    const bigHistory = "x".repeat(350_000);
    const child = fakeChild([enc.encode('{"type":"result","subtype":"success","is_error":false}\n')]);
    const adapter = createClaudeCliAdapter(provider({
      modelContextWindows: { "claude-sonnet-4-6": 200_000 },
    }), {
      which: () => "/usr/bin/claude",
      spawn: () => child as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const req = parsed({
      modelId: "claude-sonnet-4-6[1m]",
      context: {
        messages: [
          { role: "user", content: bigHistory, timestamp: 0 },
          { role: "user", content: "follow-up", timestamp: 1 },
        ],
      },
    });
    await run(adapter, req);
    const written = child.written.join("");
    expect(written).not.toContain("whole-message checkpoint");
    expect(written).toContain("x".repeat(1000));
  });

  test("resolves per-model effort ladder when modelId carries [1m] suffix and never emits invalid CLI effort", () => {
    const prov = provider({
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      modelReasoningEfforts: { "claude-sonnet-4-6": ["low", "medium", "high"] },
    });
    const args = buildArgs(CLAUDE_CLI_PROFILE, parsed({
      modelId: "claude-sonnet-4-6[1m]",
      options: { reasoning: "max" },
    }), prov);
    expect(args[args.indexOf("--effort") + 1]).toBe("high");

    const defaultMapArgs = buildArgs(CLAUDE_CLI_PROFILE, parsed({
      modelId: "claude-sonnet-5-5",
      options: { reasoning: "high" },
    }), provider({ reasoningEffortMap: { high: "default" } }));
    expect(defaultMapArgs).not.toContain("--effort");
  });

  test("only a final group changes the effort lookup and the CLI receives the original model", () => {
    const prov = provider({
      reasoningEfforts: ["low", "high", "max"],
      modelReasoningEfforts: { "model[first]": ["low", "high"] },
    });
    for (const [modelId, expected] of [
      ["model[first][second]", "high"],
      ["model[first][second] ", "max"],
      ["model[first][second", "max"],
    ] as const) {
      const args = buildArgs(CLAUDE_CLI_PROFILE, parsed({ modelId, options: { reasoning: "max" } }), prov);
      expect(args[args.indexOf("--model") + 1]).toBe(modelId);
      expect(args[args.indexOf("--effort") + 1]).toBe(expected);
    }
  });
});

describe("5. Binary discovery, POSIX process-group reap, pre-abort & stderr tail", () => {
  test("findClaudeCliBinary prefers native ~/.local/bin or ~/.claude/local over a Windows .cmd dispatcher", () => {
    const home = makeTempDir("ocx-claude-bin-");
    const localClaudeDir = join(home, ".claude", "local");
    mkdirSync(localClaudeDir, { recursive: true });
    const legacyNative = join(localClaudeDir, "claude.exe");
    writeFileSync(legacyNative, "");
    expect(findClaudeCliBinary("claude", () => "C:\\npm\\claude.cmd", home, "win32")).toBe(legacyNative);

    const localBin = join(home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const currentNative = join(localBin, "claude.exe");
    writeFileSync(currentNative, "");
    expect(findClaudeCliBinary("claude", () => "C:\\npm\\claude.cmd", home, "win32")).toBe(currentNative);
    expect(findClaudeCliBinary("claude", () => "C:\\bin\\claude.exe", home, "win32")).toBe("C:\\bin\\claude.exe");
  });

  // Real temp directories on Windows carry a drive-letter colon, which the POSIX ":" PATH
  // delimiter splits; the POSIX lookup is only meaningful against a POSIX filesystem.
  test.skipIf(process.platform === "win32")("whichFromPath skips directories that share the candidate name on POSIX", () => {
    const dir = makeTempDir("ocx-which-dir-");
    const first = join(dir, "first");
    const second = join(dir, "second");
    mkdirSync(join(first, "claude"), { recursive: true });
    mkdirSync(second, { recursive: true });
    const realFile = join(second, "claude");
    writeFileSync(realFile, "#!/bin/sh\n", { mode: 0o755 });
    expect(whichFromPath("claude", { env: { PATH: `${first}:${second}` }, platform: "linux" })).toBe(realFile);
  });

  test("pre-aborted runTurn exits immediately without calling usageAdmission or staging prompt files", async () => {
    let admissionCalls = 0;
    let spawns = 0;
    const controller = new AbortController();
    controller.abort();
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => { admissionCalls++; return { state: "available", checkedAt: 0 }; },
      which: () => "/usr/bin/claude",
      spawn: () => { spawns++; return fakeChild([]) as unknown as ChildProcess; },
    });
    const events = await run(adapter, parsed(), controller.signal);
    expect(admissionCalls).toBe(0);
    expect(spawns).toBe(0);
    expect(events).toEqual([expect.objectContaining({ type: "error", message: "Coding-agent turn was aborted before start." })]);
  });

  test("retains the fatal tail of verbose stderr beyond the 8 KiB cap", async () => {
    const noise = "deprecation warning line\n".repeat(500); // > 12 KiB
    const fatal = "FATAL_TAIL_DIAGNOSTIC_MARKER";
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/usr/bin/claude",
      spawn: () => fakeChild([], { stderr: [noise, fatal], exitCode: 1 }) as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    expect(events[0]).toMatchObject({ type: "error", message: expect.stringContaining(fatal) });
  });

  test.skipIf(process.platform === "win32")(
    "reaps the entire POSIX process group including grandchildren on abort",
    async () => {
      const dir = makeTempDir("ocx-pgid-reap-");
      const pidFile = join(dir, "grandchild.pid");
      const script = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
        'process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ready" } } }) + "\\n");',
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const controller = new AbortController();
      const adapter = createClaudeCliAdapter(provider(), {
        which: () => process.execPath,
        spawn: (_cmd, _args, options) => realSpawn(process.execPath, ["-e", script], options),
        killGraceMs: 50,
        reapTimeoutMs: 1000,
      });
      await adapter.runTurn!(parsed(), incoming(controller.signal), event => {
        if (event.type === "text_delta") controller.abort();
      });
      expect(existsSync(pidFile)).toBe(true);
      const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      // Give the OS a brief moment to finish reaping the killed process group.
      const deadline = Date.now() + 1000;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise(r => setTimeout(r, 20));
        } catch {
          alive = false;
          break;
        }
      }
      if (alive) {
        try { process.kill(grandchildPid, "SIGKILL"); } catch { /* ignore */ }
      }
      expect(alive).toBe(false);
    },
    10000,
  );
});

describe("6. Stable replay & multimodal image edge cases", () => {
  test("imagePart handles RFC 2397 data URL parameters, uppercase BASE64, and whitespace in payload", () => {
    expect(imagePart("data:image/png;charset=utf-8;BASE64,QUFB\nQkJC")).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "QUFBQkJC" },
    });
    expect(imagePart("data:image/png;base64,   ")).toBeUndefined();
  });

  test("stable replay retains originating assistant call for every paired result in a trailing parallel tool batch", () => {
    const call: OcxMessage = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call_a", name: "read", arguments: { path: "a" } },
        { type: "toolCall", id: "call_b", name: "read", arguments: { path: "b" } },
      ],
      timestamp: 0,
    };
    const resA: OcxMessage = { role: "toolResult", toolCallId: "call_a", toolName: "read", content: "A".repeat(40), isError: false, timestamp: 1 };
    const resUnknown: OcxMessage = { role: "toolResult", toolCallId: "call_unknown", toolName: "read", content: "B", isError: false, timestamp: 2 };
    const lines = buildStableClaudeConversationInput(
      parsed({ context: { messages: [{ role: "user", content: "old".repeat(80), timestamp: 0 }, call, resA, resUnknown] } }),
      { maxHistoryChars: 30 },
    );
    const text = lines.join("");
    expect(text).toContain("call_id: call_a");
    expect(text).toContain("[Tool call: read (call_id: call_a)");
  });

  test("buildArgs allows listed new reasoning levels and runTurn emits mappedReasoningLogForNewLevel once per physical send", async () => {
    const { buildArgs, createClaudeCliAdapter } = await import("../../src/adapters/claude-cli/adapter");
    const { CLAUDE_CLI_PROFILES } = await import("../../src/adapters/claude-cli/profiles");
    const { createTranslatorBudget } = await import("../../src/lib/translator-budget");
    const prov = {
      adapter: "claude-cli" as const, baseUrl: CLAUDE_CLI_PROFILES[0]!.canonicalBaseUrl, apiKey: "",
      modelReasoningEfforts: { "claude-opus-5": ["low", "future"], "claude-sonnet-5": ["low"] },
      modelReasoningEffortMap: { "claude-mapped": { future: "high" } },
    };
    const listedArgs = buildArgs(CLAUDE_CLI_PROFILES[0]!, parsed({ modelId: "claude-opus-5", options: { reasoning: "future" } }), prov);
    expect(listedArgs).toContain("--effort");
    expect(listedArgs[listedArgs.indexOf("--effort") + 1]).toBe("future");

    const runCase = async (modelId: string, reasoning: string) => {
      const logs: unknown[] = [];
      let sends = 0;
      const adapter = createClaudeCliAdapter(prov, {
        which: () => "/usr/bin/claude",
        usageAdmission: async () => ({ state: "allowed" }),
        delegationCheck: () => undefined,
        spawn: () => {
          const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number; exitCode: number | null; killed: boolean; kill: () => boolean };
          child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
          child.pid = 9999; child.exitCode = null; child.killed = false; child.kill = () => true;
          queueMicrotask(() => {
            child.stdout.write(`${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false })}\n`);
            child.stdout.end(); child.exitCode = 0; child.emit("close", 0);
          });
          return child as never;
        },
      });
      const events: { type: string }[] = [];
      await adapter.runTurn!(parsed({ modelId, options: { reasoning } }), {
        headers: new Headers(), translatorBudget: createTranslatorBudget(),
        onPhysicalSend: () => { sends++; },
        onReasoningLog: log => logs.push(log),
      }, event => { events.push(event); });
      expect(events.some(event => event.type === "done")).toBe(true);
      expect(events.some(event => event.type === "error")).toBe(false);
      return { logs, sends };
    };

    expect(await runCase("claude-opus-5", "future")).toEqual({ logs: [undefined], sends: 1 });
    expect(await runCase("claude-mapped", "future")).toEqual({
      logs: [{ effectiveEffort: "high", wireField: "effort", wireValue: "high" }], sends: 1,
    });
    expect(await runCase("claude-sonnet-5", "future")).toEqual({
      logs: [{ effectiveEffort: "default" }], sends: 1,
    });
  });
});
