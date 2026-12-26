import { beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { clearClaudeCliSessionsForTests, createClaudeCliAdapter, type ClaudeCliAdapterDeps } from "../../src/adapters/claude-cli/adapter";
import { CLAUDE_CLI_PROFILE, clearClaudeCliBinaryCache } from "../../src/adapters/claude-cli/profiles";
import { CODEBUDDY_GLOBAL_PROFILE } from "../../src/adapters/codebuddy/profiles";
import type { CodingAgentProviderProfile } from "../../src/adapters/coding-agent/profile";
import { runCodingAgentTurn } from "../../src/adapters/coding-agent/turn";
import { QODER_GLOBAL_PROFILE } from "../../src/adapters/qoder/profiles";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const DEFAULT_MS = 300_000;
const INITIALIZE_MS = 30_000;
const SUCCESS = '{"type":"result","subtype":"success","is_error":false}\n';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => clearClaudeCliBinaryCache());

function testClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const delays: number[] = [];
  return {
    delays,
    setTimeout: ((callback: () => void, ms = 0) => {
      const id = nextId++;
      delays.push(ms);
      timers.set(id, { at: now + ms, callback });
      return id;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((id: unknown) => {
      if (id === undefined) throw new Error("clearTimeout received an absent timer");
      timers.delete(id as number);
    }) as typeof clearTimeout,
    async advanceBy(ms: number) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].callback();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

type Mode = "one-shot" | "persistent";
interface StartOptions { turnTimeoutMs?: number; depsTimeoutMs?: number; profile?: CodingAgentProviderProfile }

/** Start a turn on a child that stays silent and only closes when the test closes it. */
async function startTurn(mode: Mode, options: StartOptions = {}) {
  const clock = testClock();
  const abort = new AbortController();
  const owner = new AbortController();
  const ready = Promise.withResolvers<void>();
  const events: AdapterEvent[] = [];
  const signals: unknown[] = [];
  const stdout = new PassThrough();
  const child = new EventEmitter() as ChildProcess;
  let input = "";
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      input += String(chunk);
      for (let end = input.indexOf("\n"); end >= 0; end = input.indexOf("\n")) {
        const frame = JSON.parse(input.slice(0, end)) as Record<string, unknown>;
        input = input.slice(end + 1);
        if (frame.type === "control_request") {
          queueMicrotask(() => stdout.write(`${JSON.stringify({
            type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response: {} },
          })}\n`));
        } else if (frame.type === "user") ready.resolve();
      }
      callback();
    },
  });
  Object.assign(child, { stdout, stderr: new PassThrough(), stdin, killed: false, exitCode: null });
  child.kill = signal => { signals.push(signal); return true; };
  const close = () => {
    if (child.exitCode !== null) return;
    Object.assign(child, { exitCode: 0 });
    stdout.end();
    child.emit("close", 0, null);
  };

  const deps: ClaudeCliAdapterDeps = {
    which: () => "/fixture/coding-agent",
    platform: "darwin",
    spawn: () => child,
    usageAdmission: async () => ({ state: "available", checkedAt: 0 }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    ...(options.depsTimeoutMs !== undefined ? { timeoutMs: options.depsTimeoutMs } : {}),
  };
  const profile = options.profile ?? CLAUDE_CLI_PROFILE;
  const provider = {
    adapter: profile.providerId,
    baseUrl: profile.canonicalBaseUrl,
    ...(options.profile ? { apiKey: "fixture-only" } : {}),
    ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
  } as OcxProviderConfig;
  const parsed = {
    modelId: "claude-opus-5-5",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "fixture", timestamp: 0 }] },
    ...(mode === "persistent" ? { _acpResumeOwner: { key: "turn-timeout", signal: owner.signal } } : {}),
  } as unknown as OcxParsedRequest;
  const incoming = { headers: new Headers(), translatorBudget: createTestTranslatorBudget(), abortSignal: abort.signal };
  const emit = (event: AdapterEvent) => { events.push(event); };
  const turn = options.profile
    ? runCodingAgentTurn({
        profiles: [profile], provider, parsed, incoming, emit, buildArgs: () => [], buildEnv: () => ({}), deps,
      })
    : createClaudeCliAdapter(provider, deps).runTurn!(parsed, incoming, emit);
  await Promise.race([ready.promise, turn.then(() => { throw new Error(JSON.stringify(events)); })]);
  await flush();
  return {
    clock, abort, events, signals, stdout, turn, close,
    /** Timers armed for the turn itself, without the persistent initialize handshake. */
    turnDelays: () => mode === "persistent" ? clock.delays.slice(clock.delays.indexOf(INITIALIZE_MS) + 1) : clock.delays,
    async cleanup() {
      abort.abort();
      close();
      await turn;
      await clearClaudeCliSessionsForTests();
      owner.abort();
    },
  };
}

const timedOut = expect.objectContaining({ type: "error", code: "timeout", status: 504, retryable: true });

for (const mode of ["one-shot", "persistent"] as const) {
  describe(`claude-cli ${mode} turn ceiling`, () => {
    for (const [name, options, expected] of [
      ["the 300000 ms default when unset", {}, DEFAULT_MS],
      ["a configured provider value", { turnTimeoutMs: 1_800_000 }, 1_800_000],
      ["an injected value over the provider value", { turnTimeoutMs: 0, depsTimeoutMs: 1_234 }, 1_234],
    ] as const) {
      test(`uses ${name}`, async () => {
        const run = await startTurn(mode, options);
        try {
          expect(run.turnDelays()).toEqual([expected]);
          await run.clock.advanceBy(expected - 1);
          expect(run.events).toEqual([]);
          expect(run.signals).toEqual([]);
          await run.clock.advanceBy(1);
          run.close();
          await run.turn;
          expect(run.events).toEqual([timedOut]);
        } finally { await run.cleanup(); }
      });
    }

    test("0 arms no ceiling and a late result still completes the turn", async () => {
      const run = await startTurn(mode, { turnTimeoutMs: 0 });
      try {
        expect(run.turnDelays()).toEqual([]);
        await run.clock.advanceBy(86_400_000);
        expect(run.events).toEqual([]);
        expect(run.signals).toEqual([]);
        run.stdout.write(SUCCESS);
        if (mode === "one-shot") run.close();
        await run.turn;
        expect(run.events.at(-1)).toMatchObject({ type: "done" });
      } finally { await run.cleanup(); }
    });

    test("client cancellation still ends a turn without a ceiling", async () => {
      const run = await startTurn(mode, { turnTimeoutMs: 0 });
      try {
        run.abort.abort();
        await flush();
        run.close();
        await run.turn;
        expect(run.signals).toEqual(["SIGTERM"]);
        expect(run.events).toEqual([expect.objectContaining({ type: "error", message: "Claude Code turn was aborted." })]);
      } finally { await run.cleanup(); }
    });
  });
}

for (const profile of [CODEBUDDY_GLOBAL_PROFILE, QODER_GLOBAL_PROFILE]) {
  for (const [turnTimeoutMs, expected] of [[undefined, [DEFAULT_MS]], [900_000, [900_000]], [0, []]] as const) {
    test(`${profile.label} arms ${JSON.stringify(expected)} for turnTimeoutMs=${turnTimeoutMs}`, async () => {
      const run = await startTurn("one-shot", { profile, ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}) });
      try {
        expect(run.turnDelays()).toEqual([...expected]);
      } finally { await run.cleanup(); }
    });
  }
}
