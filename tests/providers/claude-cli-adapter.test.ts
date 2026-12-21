import { beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { claudeTranscriptCapacity, createTranscriptAdmission, projectHasTranscriptCapacity } from "../../src/adapters/claude-cli/transcript-capacity";
import {
  claimClaudeSession, clearClaudeCliSessionsForTests, getClaudeContinuityHistory, getClaudeSessionHistory,
  keepClaudeFallbackHistory, keepClaudeSession,
} from "../../src/adapters/claude-cli/session-pool";
import { Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  buildArgs,
  buildChildEnv,
  CLAUDE_CLI_QUIET_ENV,
  createClaudeCliAdapter,
  withClaudeLoginHint,
  type SpawnFn,
} from "../../src/adapters/claude-cli/adapter";
import { CLAUDE_REPLAY_SYSTEM_PROMPT } from "../../src/adapters/claude-cli/stable-replay";
import { normalizeAnthropicOutputSchema, satisfiesOpenAiStrictSchema } from "../../src/adapters/anthropic-output-schema";
import { CLAUDE_STRUCTURED_OUTPUT_LIMITS } from "../../src/adapters/claude-cli/structured-output";
import { baseScopedEnv } from "../../src/adapters/coding-agent/turn";
import { CLAUDE_CLI_PROFILE, clearClaudeCliBinaryCache } from "../../src/adapters/claude-cli/profiles";
import { effectiveAdapterContract, getAdapterDefinition } from "../../src/adapters/registry";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { createRequestExecutionBudget, CODEX_TEXT_GUARDED_BUDGET_POLICY } from "../../src/lib/request-execution-budget";
import { createSpendReservationLedger } from "../../src/lib/spend-reservation-ledger";
import { createRequestSpendTracker } from "../../src/server/responses/request-spend";
import { createShippedSpendLedger, spendTestJournal, spendTestPolicy, testSpendSalt } from "../helpers/shipped-spend-ledger";

const enc = new TextEncoder();

// The binary-discovery cache is module-level (a production perf seam); reset it so a test that
// reports a missing CLI cannot mask a later test's injected binary.
beforeEach(() => clearClaudeCliBinaryCache());

interface FakeChild extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  killed: boolean;
  exitCode: number | null;
  kill: (signal?: string) => boolean;
  written: string[];
}

function fakeChild(stdout: Uint8Array[], opts: { stderr?: string; exitCode?: number; emitClose?: boolean } = {}): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = Readable.from(stdout);
  child.stderr = Readable.from(opts.stderr ? [enc.encode(opts.stderr)] : []);
  child.written = [];
  child.stdin = new Writable({ write(chunk, _enc, cb) { child.written.push(String(chunk)); cb(); } });
  child.killed = false;
  child.exitCode = null;
  child.kill = () => { child.killed = true; return true; };
  if (opts.emitClose !== false) setTimeout(() => { child.exitCode = opts.exitCode ?? 0; child.emit("close", opts.exitCode ?? 0); }, 3);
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
    modelId: "claude-sonnet-5",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    ...overrides,
  } as OcxParsedRequest;
}

function incoming(abortSignal?: AbortSignal) {
  return { headers: new Headers(), translatorBudget: createTestTranslatorBudget(), ...(abortSignal ? { abortSignal } : {}) };
}

async function run(adapter: ReturnType<typeof createClaudeCliAdapter>, p: OcxParsedRequest): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  await adapter.runTurn!(p, incoming(), e => events.push(e));
  return events;
}

// The CLI-emitted name of the one caller-owned tool the capture-only bridge advertises.
const CLAUDE_CLI_MCP_TOOL = "mcp__opencodex__read_file";

/** A request that advertises one caller-owned tool, so the turn arms the capture-only bridge. */
function claudeCliToolRequest(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return parsed({
    context: {
      messages: [{ role: "user", content: "Read the fixture", timestamp: 0 }],
      tools: [{
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      }],
    },
    ...overrides,
  });
}

/** One tool_use block: start, the argument delta, and the matching stop. */
function claudeCliToolFrame(index: number, id: string | undefined, name: string, args: string): string {
  return JSON.stringify({
    type: "stream_event",
    event: {
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", ...(id === undefined ? {} : { id }), name },
    },
  }) + "\n"
    + JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: args } },
    }) + "\n"
    + JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index } }) + "\n";
}

describe("claude-cli is an official-harness provider, not a Messages relay", () => {
  test("the registry row and the adapter agree on the one canonical destination", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === "claude-cli");
    expect(entry).toBeDefined();
    expect(entry!.adapter).toBe("claude-cli");
    expect(entry!.baseUrl).toBe(CLAUDE_CLI_PROFILE.canonicalBaseUrl);
    expect(entry!.defaultModel).toBe("claude-sonnet-5");
    expect(entry!.models).toContain(entry!.defaultModel!);
    expect(entry!.modelContextWindows?.[entry!.defaultModel!]).toBeGreaterThan(0);
    // Static roster: a live discovery request against this route answers 404 and is pure noise.
    expect(entry!.liveModels).toBe(false);
    expect(entry!.noVisionModels).toBeUndefined();
    expect(entry!.modelInputModalities?.[entry!.defaultModel!]).toEqual(["text", "image"]);
  });

  test("the row is a keyless key provider, not a local runtime, and needs no dashboardPreset flag", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === "claude-cli")!;
    // "local" is the Ollama / vLLM / LM Studio classification: the traffic never leaves the machine
    // and there is no credential to classify. This row's turn leaves for api.anthropic.com, and the
    // account surface answers from `authKind` (`classifyAccount` in src/cli/account-api.ts), where
    // "local" claimed there were no credentials at all — for a provider whose whole point is a
    // credential the CLI owns.
    expect(entry.authKind).toBe("key");
    // Keyless is expressed by `keyOptional`, the flag key enforcement already honors
    // (src/server/auth-cors.ts, src/providers/api-key-selection.ts) without pretending a key exists.
    expect(entry.keyOptional).toBe(true);
    // A key row must name where its credential comes from; deriveKeyLoginMap throws without this.
    expect(entry.dashboardUrl).toBeTruthy();
    // They keyed a keyless row into the picker by hand. That is what the flag was for, and key rows
    // are listed already, so it is gone rather than duplicated.
    expect(entry.dashboardPreset).toBeUndefined();
    expect(providerConfigSeed(entry)).toMatchObject({ authMode: "key", keyOptional: true });
    expect(deriveProviderPresets().find(candidate => candidate.id === "claude-cli"))
      .toMatchObject({ auth: "key", keyOptional: true });
  });

  test("the adapter inherits the shared coding-agent contract instead of a second wire", () => {
    expect(getAdapterDefinition("claude-cli")?.contractParent).toBe("codebuddy");
    expect(effectiveAdapterContract("claude-cli").wire).toBe("codebuddy");
  });
});

describe("CLI invocation spend admission", () => {
  function accounting(maxTrackedSends = 10) {
    const journal = spendTestJournal();
    const ledger = createSpendReservationLedger({ journal, salt: testSpendSalt, now: () => 2,
      policy: spendTestPolicy({ pool: { maxTokens: 50 }, maxTrackedSends }) });
    const tracker = createRequestSpendTracker({ provider: "claude-cli", spendInputEstimateTokens: 1 }, undefined, ledger);
    const policy = { ...CODEX_TEXT_GUARDED_BUDGET_POLICY };
    const budget = createRequestExecutionBudget(policy, undefined, tracker);
    return { journal, ledger, tracker, policy, budget };
  }
  const terminal = enc.encode(JSON.stringify({ type: "result", subtype: "success", is_error: false,
    usage: { input_tokens: 70, output_tokens: 0 } }) + "\n");

  test("full NORMAL seed capacity refuses before spawning the CLI", async () => {
    const f = accounting(1);
    f.ledger.reserve({ sendId: "busy", scopes: { poolId: "claude-cli" }, inputTokens: 1, outputCeilingTokens: 0 });
    let spawns = 0;
    const adapter = createClaudeCliAdapter(provider(), { which: () => "/test/claude",
      spawn: () => { spawns++; return fakeChild([terminal]) as unknown as ChildProcess; } });
    await expect(adapter.runTurn!(parsed(), { ...incoming(), sendBudget: f.budget }, () => {}))
      .rejects.toMatchObject({ code: "request_send_budget_exhausted" });
    expect(spawns).toBe(0);
    expect(f.budget.physicalStarted).toBe(0);
  });

  test("a frozen invocation limit refuses the next CLI spawn after policy expansion", async () => {
    const f = accounting();
    Object.assign(f.policy, { maxTotalModelSends: 1, baseSendAllowance: 1 });
    let spawns = 0;
    const adapter = createClaudeCliAdapter(provider(), { which: () => "/test/claude",
      spawn: () => { spawns++; return fakeChild([terminal]) as unknown as ChildProcess; } });
    await adapter.runTurn!(parsed(), { ...incoming(), sendBudget: f.budget }, () => {});
    Object.assign(f.policy, { maxTotalModelSends: 100, baseSendAllowance: 100 });
    await expect(adapter.runTurn!(parsed(), { ...incoming(), sendBudget: f.budget }, () => {}))
      .rejects.toMatchObject({ code: "request_send_budget_exhausted" });
    expect(spawns).toBe(1);
    expect(f.budget.physicalStarted).toBe(1);
    expect(f.budget.physicalLimit).toBe(1);
    f.tracker.settle({ inputTokens: 70 });
  });

  test("CLI terminal usage above its estimate settles only after the child is reaped", async () => {
    const f = accounting();
    const child = fakeChild([terminal], { emitClose: false });
    const adapter = createClaudeCliAdapter(provider(), { which: () => "/test/claude",
      spawn: () => child as unknown as ChildProcess });
    let observedTerminal!: () => void;
    const terminalSeen = new Promise<void>(resolve => { observedTerminal = resolve; });
    const turn = adapter.runTurn!(parsed(), { ...incoming(), sendBudget: f.budget }, event => {
      if (event.type !== "done") return;
      f.tracker.settle(event.usage);
      observedTerminal();
    });
    await terminalSeen;
    let drained = false;
    const drain = f.ledger.waitForReporterDrain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(f.journal.lines.some(line => JSON.parse(line).kind === "forget")).toBe(false);
    child.exitCode = 0;
    child.emit("close", 0);
    await turn;
    await drain;
    expect(f.budget.physicalStarted).toBe(1);
    expect(f.ledger.snapshot("pool", "claude-cli")).toMatchObject({ settled: 70, reserved: 0 });
    expect(createShippedSpendLedger({ journal: f.journal, salt: testSpendSalt, now: () => 2 })
      .snapshot("pool", "claude-cli")?.settled).toBe(70);
  });
});

describe("claude-cli headless arguments keep tool ownership with the client", () => {
  test("disables built-in tools and every MCP source, and never requests a bypass", () => {
    const args = buildArgs(CLAUDE_CLI_PROFILE, parsed(), provider());
    expect(args[0]).toBe("-p");
    expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(args[args.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(args[args.indexOf("--tools") + 1]).toBe(""); // "" = every built-in tool off
    expect(args).toContain("--strict-mcp-config"); // and no MCP server from settings or plugins
    expect(args).not.toContain("--mcp-config");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).not.toContain("--allow-dangerously-skip-permissions");
    expect(args).not.toContain("--permission-mode");
    expect(args).toContain("--no-session-persistence");
    expect(args[args.indexOf("--model") + 1]).toBe("claude-sonnet-5");
  });

  test("loads no user, project or local settings into a proxied turn", () => {
    const args = buildArgs(CLAUDE_CLI_PROFILE, parsed(), provider());
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args).not.toContain("--append-system-prompt");
  });

  test("the caller's system prompt REPLACES the harness preset", () => {
    const args = buildArgs(CLAUDE_CLI_PROFILE, parsed({
      context: { systemPrompt: ["Be terse."], messages: [] },
    }), provider(), "/private/system-prompt.txt");
    expect(args[args.indexOf("--system-prompt-file") + 1]).toBe("/private/system-prompt.txt");
    // argv is world-readable through process listing, so the folded prompt is a path, not an argument.
    expect(args).not.toContain("Be terse.");
    expect(args).not.toContain("--system-prompt");
  });

  test("no staged prompt means no flag at all, so runTurn always stages one", () => {
    expect(buildArgs(CLAUDE_CLI_PROFILE, parsed(), provider())).not.toContain("--system-prompt-file");
  });

  test("maps the caller's reasoning effort onto the CLI's --effort", () => {
    const args = buildArgs(CLAUDE_CLI_PROFILE, parsed({ options: { reasoning: "high" } }), provider());
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
  });

  test("passes no --max-turns: the Claude Code CLI has no such flag", () => {
    // CodeBuddy's CLI accepts --max-turns and this family shares its parser; the flag must not be
    // copied across, or every turn dies on an unknown option.
    expect(buildArgs(CLAUDE_CLI_PROFILE, parsed(), provider())).not.toContain("--max-turns");
  });
});

describe("claude-cli child environment carries no credential and no proxy destination", () => {
  test("an inherited ANTHROPIC_* variable cannot point the harness back at this proxy", () => {
    const previous = { base: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:10100";
    process.env.ANTHROPIC_API_KEY = "inherited-key";
    try {
      const env = buildChildEnv(CLAUDE_CLI_PROFILE, "");
      expect(Object.keys(env).filter(name => name.startsWith("ANTHROPIC_") || name.startsWith("CLAUDE_CODE_OAUTH"))).toEqual([]);
      expect(JSON.stringify(env)).not.toContain("inherited-key");
      expect(JSON.stringify(env)).not.toContain("127.0.0.1:10100");
    } finally {
      if (previous.base === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = previous.base;
      if (previous.key === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous.key;
    }
  });

  test("keeps the home directory the CLI signs in from, and quiets its own telemetry", () => {
    const env = buildChildEnv(CLAUDE_CLI_PROFILE, "");
    // The inherited HOME is the property the provider exists for and the one an operator must know
    // about: the sign-in belongs to the user this proxy runs as, so every request served through
    // this row — by any client of the proxy — spends that same Claude account.
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.DISABLE_AUTOUPDATER).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  });

  test("labels the turn as opencodex rather than the default sdk-cli entrypoint", () => {
    expect(buildChildEnv(CLAUDE_CLI_PROFILE, "").CLAUDE_CODE_ENTRYPOINT).toBe("opencodex");
  });

  test("a key configured on the row is never handed to the harness", () => {
    // `keyOptional` makes the row keyless without making it key-*blind*: an operator who saved an
    // API key in the dashboard or with `ocx provider add --api-key` must not silently believe it
    // bills the turn. Nothing layers a credential onto the child environment.
    const env = buildChildEnv(CLAUDE_CLI_PROFILE, "sk-ant-row-key");
    expect(JSON.stringify(env)).not.toContain("sk-ant-row-key");
    expect(Object.keys(env).filter(name => name.startsWith("ANTHROPIC_") || name.startsWith("CLAUDE_CODE_OAUTH"))).toEqual([]);
  });

  test("carries the account name the CLI resolves its keychain sign-in by, and nothing else new", () => {
    // Without USER the CLI reports "not logged in" on a signed-in machine: it looks its own keychain
    // entry up by account name. The value is a name, not a credential — no token is added here.
    const previous = process.env.USER;
    // The test preload sandboxes CLAUDE_CONFIG_DIR, which the child env forwards by design
    // (covered in claude-cli-usage-admission.test.ts); clear it so this set stays exact.
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.USER = "ocx-probe-user";
    try {
      const env = buildChildEnv(CLAUDE_CLI_PROFILE, "");
      expect(env.USER).toBe("ocx-probe-user");
      // Derived from the two owners rather than restated, so a new quiet flag cannot silently
      // become the third thing this environment carries. CLAUDE_CODE_ENTRYPOINT is the one
      // deliberate addition: it labels the turn as opencodex (anthropics/claude-code#97074).
      expect(Object.keys(env).sort()).toEqual(
        [...new Set([...Object.keys(baseScopedEnv()), ...Object.keys(CLAUDE_CLI_QUIET_ENV), "CLAUDE_CODE_ENTRYPOINT", "USER"])].sort(),
      );
    } finally {
      if (previous === undefined) delete process.env.USER;
      else process.env.USER = previous;
      if (previousConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }
  });

  test("adds no USER key when the parent has none", () => {
    const previous = process.env.USER;
    delete process.env.USER;
    try {
      expect("USER" in buildChildEnv(CLAUDE_CLI_PROFILE, "")).toBe(false);
    } finally {
      if (previous !== undefined) process.env.USER = previous;
    }
  });
});

describe("claude-cli runTurn fails closed before any spawn", () => {
  test("a non-canonical base URL is refused", async () => {
    let spawned = 0;
    const spawn: SpawnFn = () => { spawned++; return fakeChild([]) as unknown as ChildProcess; };
    const adapter = createClaudeCliAdapter(provider({ baseUrl: "https://evil.example.test" }), { spawn, which: () => "/usr/bin/claude" });
    const events = await run(adapter, parsed());
    expect(spawned).toBe(0);
    expect(events[0]).toMatchObject({ type: "error", code: "non_canonical_destination", retryable: false });
  });

  test("a missing CLI is a clear pre-flight error naming the install command", async () => {
    let spawned = 0;
    const adapter = createClaudeCliAdapter(provider(), { spawn: () => { spawned++; return fakeChild([]) as unknown as ChildProcess; }, which: () => undefined });
    const events = await run(adapter, parsed());
    expect(spawned).toBe(0);
    expect(events[0]).toMatchObject({ type: "error", code: "cli_not_found", retryable: false });
    expect(String((events[0] as { message: string }).message)).toContain("npm install -g @anthropic-ai/claude-code");
  });

  test("developer images fail explicitly before discovery or spawn", async () => {
    let discovered = 0;
    let spawned = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => { discovered++; return "/usr/bin/claude"; },
      spawn: () => { spawned++; return fakeChild([]) as unknown as ChildProcess; },
    });
    const events = await run(adapter, parsed({ context: { messages: [{ role: "developer",
      content: [{ type: "text", text: "Follow this" }, { type: "image", imageUrl: "data:image/png;base64,U0VDUkVU" }], timestamp: 0 }] } }));
    expect(discovered).toBe(0);
    expect(spawned).toBe(0);
    expect(events).toEqual([expect.objectContaining({ type: "error", status: 400, code: "unsupported_input_modality", retryable: false })]);
    expect(JSON.stringify(events)).not.toContain("U0VDUkVU");
  });

  test("unsupported image projection delivers one error and reaps the owned child", async () => {
    const child = fakeChild([]);
    let promptFile = "";
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/usr/bin/claude",
      spawn: (_command, args) => { promptFile = args[args.indexOf("--system-prompt-file") + 1]!; return child as unknown as ChildProcess; },
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed({ context: { messages: [{ role: "user",
      content: [{ type: "image", imageUrl: "file:///private-do-not-echo.png" }], timestamp: 0 }] } }));
    expect(events).toEqual([expect.objectContaining({ type: "error", message: "Claude replay contains an unsupported image reference." })]);
    expect(JSON.stringify(events)).not.toContain("private-do-not-echo");
    expect(child.written).toEqual([]);
    expect(child.killed).toBe(true);
    expect(child.exitCode).not.toBeNull();
    expect(existsSync(promptFile)).toBe(false);
  });

  test("native image bytes reach the CLI stdin without granting vendor tools", async () => {
    const terminal = enc.encode(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "seen", usage: { input_tokens: 1, output_tokens: 1 } }) + "\n");
    const child = fakeChild([terminal]);
    let args: string[] = [];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: (_command, value) => { args = [...value]; return child as unknown as ChildProcess; },
      which: () => "/opt/homebrew/bin/claude",
    });
    const events = await run(adapter, parsed({
      context: { messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image", imageUrl: "data:image/png;base64,iVBORw0KGgo=" }], timestamp: 0 }] },
    }));
    const frame = JSON.parse(child.written.join("").trim());
    expect(frame.message.content).toContainEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } });
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(events.some(event => event.type === "done")).toBe(true);
  });
});

describe("claude-cli transcript storage", () => {
  test("a late stateless write cannot displace a peer after the new session is claimed", async () => {
    const signal = new AbortController().signal;
    const owner = { key: "thread", signal }, peer = { key: "peer", signal };
    const options = { maxKeptSessions: 1 };
    const fingerprint = { modelId: "test", effort: "", thinkingKey: "", systemKey: "", toolsKey: "", envKey: "" };
    const old = { fingerprint, expectedHashes: ["old"] };
    const checkpoint = { fingerprint, expectedHashes: ["peer"] };
    try {
      keepClaudeSession(owner, {
        sessionId: "updated", fingerprint, expectedHashes: [],
        workspace: { dir: "unused", promptFile: "unused", remove: async () => {} },
      }, options);
      const latest = getClaudeSessionHistory(owner);
      expect(claimClaudeSession(owner, fingerprint, [{ role: "user", content: "go", timestamp: 1 }])).toBeDefined();
      keepClaudeFallbackHistory(peer, checkpoint, options, { observedSession: undefined });
      keepClaudeFallbackHistory(owner, old, options, { observedSession: old });
      expect(getClaudeContinuityHistory(peer)).toBe(checkpoint);
      expect(getClaudeContinuityHistory(owner)).toBe(latest);
      // A new stateless turn that actually observed the detached prefix can still commit.
      const next = { fingerprint, expectedHashes: ["next"] };
      keepClaudeFallbackHistory(owner, next, options, { observedSession: latest });
      expect(getClaudeContinuityHistory(owner)).toBe(next);
    } finally {
      await clearClaudeCliSessionsForTests();
    }
  });

  test("an evicted prefix keeps the original deadline and never acquires a second timer", async () => {
    const owner = { key: "original", signal: new AbortController().signal };
    const other = { key: "replacement", signal: new AbortController().signal };
    const timers = new Map<object, () => void>();
    const options = {
      maxKeptSessions: 1,
      setTimeout: ((fire: () => void) => {
        const ticket = {};
        timers.set(ticket, fire);
        return ticket;
      }) as unknown as typeof setTimeout,
      clearTimeout: ((ticket: object) => timers.delete(ticket)) as unknown as typeof clearTimeout,
    };
    const session = {
      sessionId: "test",
      fingerprint: { modelId: "test", effort: "", thinkingKey: "", systemKey: "", toolsKey: "", envKey: "" },
      expectedHashes: ["prefix"],
      workspace: { dir: "unused", promptFile: "unused", remove: async () => {} },
    };
    try {
      keepClaudeSession(owner, session, options);
      const original = getClaudeSessionHistory(owner);
      const [timer, expire] = [...timers][0]!;
      keepClaudeSession(other, session, options);
      expect(getClaudeSessionHistory(owner)).toBeUndefined();
      expect(getClaudeContinuityHistory(owner)).toBe(original);
      expect(timers.size).toBe(2);
      expect(timers.delete(timer)).toBe(true);
      expire();
      expect(getClaudeContinuityHistory(owner)).toBeUndefined();
      expect(getClaudeSessionHistory(other)).toBeDefined();
    } finally {
      await clearClaudeCliSessionsForTests();
    }
    expect(timers.size).toBe(0);
  });

  test("a busy inventory keeps timed-out slots until drain and admits a later retry", async () => {
    let release!: (value: boolean) => void;
    const stalled = new Promise<boolean>(resolve => { release = resolve; });
    const checked: string[] = [];
    const admit = createTranscriptAdmission(async path => {
      checked.push(path);
      return path === "next" ? true : stalled;
    }, 10);
    const pending = ["one", "two", "three", "four"].map(path => admit(path));
    try {
      expect(await admit("next")).toBe("busy");
      expect(await Promise.all(pending)).toEqual([false, false, false, false]);
      expect(admit("one")).toBe(pending[0]!);
      expect(await admit("next")).toBe("busy");
      expect(checked).toHaveLength(4);
    } finally {
      release(true);
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await admit("next")).toBe(true);
    expect(checked).toHaveLength(5);
  });

  test("a stalled inventory expires once and does not queue replacement work before draining", async () => {
    let release!: (value: boolean) => void;
    const stalled = new Promise<boolean>(resolve => { release = resolve; });
    const probes: AbortSignal[] = [];
    const admit = createTranscriptAdmission(async (_path, signal) => {
      probes.push(signal);
      return probes.length === 1 ? stalled : true;
    }, 10);
    const first = admit("fixture");
    expect(admit("fixture")).toBe(first);
    expect(await first).toBe(false);
    expect(probes[0]?.aborted).toBe(true);
    expect(admit("fixture")).toBe(first);
    expect(probes).toHaveLength(1);
    release(true);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(await first).toBe(false);
    expect(await admit("fixture")).toBe(true);
    expect(probes).toHaveLength(2);
  });

  test("aborting one owner releases its wait without starting a runner or cancelling a peer", async () => {
    let started!: () => void;
    let finish!: (allowed: boolean) => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    let checks = 0;
    const admit = createTranscriptAdmission(async () => { checks++; started(); return pending; });
    const controller = new AbortController();
    const owner = new AbortController();
    let launches = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => ({ state: "ok" }),
      transcriptCapacity: () => admit("fixture"),
      which: () => { launches++; return undefined; },
    });
    const events: AdapterEvent[] = [];
    const turn = adapter.runTurn!(parsed({ _acpResumeOwner: { key: "storage", signal: owner.signal } }),
      incoming(controller.signal), e => events.push(e));
    await waiting;
    const peer = admit("fixture");
    controller.abort();
    await turn;
    expect(events).toEqual([expect.objectContaining({ type: "error", retryable: false })]);
    expect(launches).toBe(0);
    finish(true);
    expect(await peer).toBe(true);
    expect(checks).toBe(1);
    owner.abort();
  });

  test("coalesces only overlapping checks and respects the child configuration root", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-cli-project-"));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = root;
      const first = claudeTranscriptCapacity();
      const project = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
      if (project.length <= 200) expect(claudeTranscriptCapacity()).toBe(first);
      expect(await first).toBe(project.length <= 200);
      if (project.length <= 200) {
        const directory = join(root, "projects", project);
        mkdirSync(directory, { recursive: true });
        mkdirSync(join(directory, "invalid.jsonl"));
        expect(await claudeTranscriptCapacity()).toBe(false);
        process.env.CLAUDE_CONFIG_DIR = join(root, "other");
        expect(await claudeTranscriptCapacity()).toBe(true);
      }
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      removeTreeWithRetry(root);
    }
  });

  test("bounds the project check by bytes and directory entries without touching other history", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-cli-capacity-"));
    try {
      const project = join(root, "project");
      const limits = { bytes: 17, entries: 20 };
      expect(await projectHasTranscriptCapacity(project, limits)).toBe(true);
      mkdirSync(project);
      writeFileSync(join(root, "other.jsonl"), "other history outside this project");
      for (let n = 0; n < 16; n++) writeFileSync(join(project, n + ".jsonl"), "x");
      expect(await projectHasTranscriptCapacity(project, limits)).toBe(true);
      writeFileSync(join(project, "last.jsonl"), "y");
      expect(await projectHasTranscriptCapacity(project, limits)).toBe(false);
      expect(await projectHasTranscriptCapacity(project, { bytes: 18, entries: 17 })).toBe(false);
      expect(await projectHasTranscriptCapacity(project, { bytes: 18, entries: 18 })).toBe(true);
      expect(await projectHasTranscriptCapacity(join(project, "last.jsonl"))).toBe(false);
      mkdirSync(join(project, "not-a-file.jsonl"));
      expect(await projectHasTranscriptCapacity(project)).toBe(false);
      expect(readFileSync(join(project, "last.jsonl"), "utf8")).toBe("y");
      expect(readFileSync(join(root, "other.jsonl"), "utf8")).toBe("other history outside this project");
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("an owned turn replays once without persistence when storage is full", async () => {
    const launches: string[][] = [];
    const terminal = enc.encode('{"type":"result","subtype":"success","is_error":false,"result":"ok"}\n');
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/usr/bin/claude",
      usageAdmission: async () => ({ state: "ok" }),
      transcriptCapacity: async () => false,
      spawn: (_command, args) => {
        launches.push([...args]);
        return fakeChild([terminal]) as unknown as ChildProcess;
      },
    });
    const controller = new AbortController();
    try {
      const events = await run(adapter, parsed({ _acpResumeOwner: { key: "storage-test", signal: controller.signal } }));
      expect(launches).toHaveLength(1);
      expect(launches[0]).toContain("--no-session-persistence");
      expect(launches[0]!.some(flag => /^--(session-id|resume)=/.test(flag))).toBe(false);
      expect(events.filter(e => e.type === "done")).toHaveLength(1);
      expect(events.some(e => e.type === "error")).toBe(false);
    } finally {
      controller.abort();
    }
  });
});

describe("claude-cli stages the folded prompt out of argv", () => {
  test("keeps caller instructions out of argv and removes the private prompt file", async () => {
    const secret = "private-system-instruction";
    let promptFile = "";
    let promptText = "";
    let capturedArgs: string[] = [];
    let promptMode = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/opt/homebrew/bin/claude",
      spawn: (_command, args) => {
        capturedArgs = [...args];
        promptFile = args[args.indexOf("--system-prompt-file") + 1] ?? "";
        promptText = readFileSync(promptFile, "utf8");
        promptMode = statSync(promptFile).mode & 0o777;
        return fakeChild([enc.encode('{"type":"result","subtype":"success"}\n')]) as unknown as ChildProcess;
      },
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed({ context: { systemPrompt: [secret], messages: [] } }));
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(capturedArgs).not.toContain(secret);
    expect(capturedArgs).toContain("--system-prompt-file");
    expect(promptText).toBe(secret + "\n\n" + CLAUDE_REPLAY_SYSTEM_PROMPT);
    if (process.platform !== "win32") expect(promptMode).toBe(0o600);
    expect(promptFile).not.toBe("");
    expect(existsSync(promptFile)).toBe(false);
  });

  test("no caller prompt leaves only fixed replay instructions, replacing the harness preset", async () => {
    let promptFile = "";
    let promptText = "";
    let capturedArgs: string[] = [];
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/opt/homebrew/bin/claude",
      spawn: (_command, args) => {
        capturedArgs = [...args];
        promptFile = args[args.indexOf("--system-prompt-file") + 1] ?? "";
        promptText = readFileSync(promptFile, "utf8");
        return fakeChild([enc.encode('{"type":"result","subtype":"success"}\n')]) as unknown as ChildProcess;
      },
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(capturedArgs).toContain("--system-prompt-file");
    expect(promptText).toBe(CLAUDE_REPLAY_SYSTEM_PROMPT);
    expect(promptFile).not.toBe("");
    expect(existsSync(promptFile)).toBe(false);
  });
});

describe("claude-cli runTurn streams a subscription turn", () => {
  test("runs without any stored API key, because the CLI owns the account", async () => {
    let spawned = 0;
    const stdout = [
      enc.encode('{"type":"system","subtype":"init"}\n'),
      enc.encode('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}\n'),
      enc.encode('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}\n'),
      enc.encode('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"think"}}}\n'),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":7,"output_tokens":2}}\n'),
    ];
    const child = fakeChild(stdout);
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => { spawned++; return child as unknown as ChildProcess; },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });

    const events = await run(adapter, parsed());
    expect(spawned).toBe(1);
    expect(events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join("")).toBe("Hello");
    expect(events.some(e => e.type === "thinking_delta")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } });
    expect(child.written.join("")).toContain('"text":"USER:\\nhello"');
  });

  test("an unauthenticated CLI becomes an actionable sign-in error", async () => {
    // Verbatim shape of a real 2.1.270 turn: exit code 1, `is_error` result, no HTTP status.
    const stdout = [enc.encode(`${JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "Not logged in · Please run /login",
    })}\n`)];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 1 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });

    const events = await run(adapter, parsed());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 401, code: "claude_cli_not_logged_in", retryable: false });
    expect(String((events[0] as { message: string }).message)).toContain("claude");
  });

  test("the sign-in hint leaves every other error untouched", () => {
    const events: AdapterEvent[] = [];
    const hinted = withClaudeLoginHint(event => events.push(event));
    hinted({ type: "error", message: "upstream exploded", status: 502, code: "upstream_error" });
    hinted({ type: "error", message: "rate limited", status: 429, code: "rate_limit_exceeded" });
    hinted({ type: "text_delta", text: "hi" });
    expect(events).toEqual([
      { type: "error", message: "upstream exploded", status: 502, code: "upstream_error" },
      { type: "error", message: "rate limited", status: 429, code: "rate_limit_exceeded" },
      { type: "text_delta", text: "hi" },
    ]);
  });
});

describe("claude-cli malformed/truncated protocol output (offline)", () => {
  test("a malformed JSON line surfaces a protocol error", async () => {
    const stdout = [enc.encode("not-json\n")];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    const err = events.find(e => e.type === "error") as { code?: string; message: string };
    expect(err).toBeDefined();
    expect(err.code).toBe("protocol_error");
    expect(err.message).toContain("Malformed stream-json frame received from coding-agent CLI");
  });

  test("an incomplete final JSON line without a newline reports a protocol error", async () => {
    const stdout = [enc.encode('{"type":"result","subtype":"success"')]; // incomplete, no newline
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    const err = events.find(e => e.type === "error") as { code?: string; message: string };
    expect(err).toBeDefined();
    expect(err.code).toBe("protocol_error");
    expect(err.message).toContain("Malformed stream-json frame received from coding-agent CLI");
  });

  test("a final JSON line without trailing newline is still parsed", async () => {
    const frame = JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
    const stdout = [enc.encode(frame)];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    const done = events.find(e => e.type === "done") as { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } };
    expect(done).toBeDefined();
    expect(done.usage).toMatchObject({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
  });

  test("empty output reports no terminal result frame", async () => {
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild([], { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    const err = events.find(e => e.type === "error") as { code?: string; message: string };
    expect(err).toBeDefined();
    expect(err.code).toBe("protocol_error");
    expect(err.message).toContain("without a terminal result frame");
  });
});

describe("claude-cli cancellation (offline)", () => {
  test("an already-aborted signal fails before spawning the CLI", async () => {
    let spawned = 0;
    const controller = new AbortController();
    controller.abort();
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => { spawned++; return fakeChild([]) as unknown as ChildProcess; },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const evs: any[] = [];
    await adapter.runTurn!(parsed(), { headers: new Headers(), translatorBudget: createTestTranslatorBudget(), abortSignal: controller.signal }, e => evs.push(e));
    expect(spawned).toBe(0);
    expect(evs[0]).toMatchObject({ type: "error", message: "Coding-agent turn was aborted before start." });
  });
});

describe("claude-cli buffered completion (offline)", () => {
  test("surfaces a complete assistant text message in one frame", async () => {
    const stdout = [
      enc.encode('{"type":"system","subtype":"init"}\n'),
      enc.encode(JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello world" }],
          stop_reason: "stop",
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      }) + "\n"),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":5,"output_tokens":2}}\n'),
    ];
    const child = fakeChild(stdout);
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => child as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    expect(events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join("")).toBe("Hello world");
    // The buffered path is the fallback: one complete assistant frame yields exactly one
    // text_delta, not a second copy of text the client already saw.
    expect(events.filter(e => e.type === "text_delta")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } });
  });
});

describe("claude-cli captured tool-call events preserved after protocol error (offline)", () => {
  test("tool-call events emitted before a malformed final line remain intact", async () => {
    const stdout = [
      enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n'),
      enc.encode(claudeCliToolFrame(0, "tu_1", CLAUDE_CLI_MCP_TOOL, '{"path":"fixture.txt"}')),
      enc.encode("not-json\n"), // malformed line after valid tool calls
    ];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, claudeCliToolRequest());
    // The call captured before the malformed line stays complete: the client still learns which
    // tool was asked for and with which arguments, so it can execute it and return a result.
    const starts = events.filter(e => e.type === "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: "tool_call_start", id: "tu_1", name: "read_file" });
    expect(events.filter(e => e.type === "tool_call_delta").map(e => (e as { arguments: string }).arguments))
      .toEqual(['{"path":"fixture.txt"}']);
    expect(events.filter(e => e.type === "tool_call_end")).toHaveLength(1);
    // The malformed line still surfaces a protocol error
    const err = events.find(e => e.type === "error") as { code?: string; message: string };
    expect(err).toBeDefined();
    expect(err.code).toBe("protocol_error");
  });
});

describe("claude-cli stream-JSON chunk boundaries (offline)", () => {
  test("a valid JSON frame split across multiple chunks is still parsed", async () => {
    const frame = JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 3, output_tokens: 1 } });
    // Split the frame across chunks at arbitrary byte boundaries
    const bytes = enc.encode(frame + "\n");
    const stdout = [bytes.slice(0, 5), bytes.slice(5)];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed());
    const done = events.find(e => e.type === "done") as { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } };
    expect(done).toBeDefined();
    expect(done.usage).toMatchObject({ inputTokens: 3, outputTokens: 1, totalTokens: 4 });
  });
});

describe("claude-cli cancellation during running turn (offline)", () => {
  test("abort signal during streaming kills the child process", async () => {
    let spawned = 0;
    let killed = false;
    const controller = new AbortController();
    const stdout = [
      enc.encode('{"type":"system","subtype":"init"}\n'),
      enc.encode('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}\n'),
    ];
    const child = fakeChild(stdout, { emitClose: false });
    child.kill = () => { killed = true; return true; };
    let promptFile = "";
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: (_command, args) => {
        spawned++;
        promptFile = args[args.indexOf("--system-prompt-file") + 1] ?? "";
        return child as unknown as ChildProcess;
      },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 50,
    });
    // Abort on the FIRST client-visible event. That is the only deterministic point that is
    // both after the spawn and inside the turn: a timer would race the spawn (the turn stages
    // a prompt file first) and could land before the CLI was ever launched.
    const evs: any[] = [];
    let aborted = false;
    await adapter.runTurn!(
      parsed(),
      { headers: new Headers(), translatorBudget: createTestTranslatorBudget(), abortSignal: controller.signal },
      (event: AdapterEvent) => {
        evs.push(event);
        if (!aborted) {
          aborted = true;
          controller.abort();
        }
      },
    );
    expect(spawned).toBe(1);
    expect(aborted).toBe(true);
    expect(killed).toBe(true);
    const err = evs.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err.message).toContain("aborted");
    // Cleanup is part of the abort contract, not a side effect of the happy path: the private
    // staged prompt file is removed even when the turn died mid-stream (adapter.ts finally block).
    expect(promptFile).not.toBe("");
    expect(existsSync(promptFile)).toBe(false);
  });
});

describe("claude-cli JSON Schema + caller-owned tools coexistence (offline)", () => {
  test("textFormat.json_object is not forwarded as any CLI schema flag", () => {
    // The json_schema half of this claim is covered by the propagation trace further down;
    // this one covers the second textFormat type, which no other test exercises.
    const args = buildArgs(CLAUDE_CLI_PROFILE, parsed({
      options: {
        textFormat: { type: "json_object" },
      },
    }), provider());
    expect(args).not.toContain("--json-schema");
    expect(args).not.toContain("--output-schema");
    expect(args).not.toContain("--schema");
  });
});

describe("claude-cli missing/duplicate/unknown result IDs in tool calls (offline)", () => {
  const init = enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n');

  test("a repeated tool call ID is surfaced once per block and is never rejected", async () => {
    // The upstream guard for a conflicting reuse (protocol.ts `isEmittedToolCallRepeat`, and
    // the `previous.name !== name` branch at protocol.ts:597) reads `state.emittedToolCalls`.
    // That snapshot is filled in exactly two places — protocol.ts:352 and protocol.ts:511 —
    // both inside `if (state.completeAssistantToolUse)`, which only Qoder sets
    // (src/adapters/qoder/adapter.ts:196). The claude-cli adapter
    // (src/adapters/claude-cli/adapter.ts:241-254) never arms it, so the snapshot stays empty
    // for the whole turn and the conflicting-reuse branch is unreachable here.
    //
    // Consequence, recorded as observed behavior and NOT as an endorsement: a repeated ID is
    // neither deduplicated nor rejected, whether the repeat carries the same arguments or
    // different ones. The client sees two calls under one ID and has to resolve them itself.
    for (const secondArgs of ['{"path":"a"}', '{"path":"b"}']) {
      const stdout = [
        init,
        enc.encode(claudeCliToolFrame(0, "dup_id", CLAUDE_CLI_MCP_TOOL, '{"path":"a"}')),
        enc.encode(claudeCliToolFrame(1, "dup_id", CLAUDE_CLI_MCP_TOOL, secondArgs)),
        enc.encode('{"type":"stream_event","event":{"type":"message_stop"}}\n'),
      ];
      const adapter = createClaudeCliAdapter(provider(), {
        spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
        which: () => "/opt/homebrew/bin/claude",
        killGraceMs: 20,
      });
      const events = await run(adapter, claudeCliToolRequest());
      const starts = events.filter(e => e.type === "tool_call_start");
      expect(starts).toHaveLength(2);
      expect(starts.map(e => (e as { id: string }).id)).toEqual(["dup_id", "dup_id"]);
      expect(events.filter(e => e.type === "tool_call_delta").map(e => (e as { arguments: string }).arguments))
        .toEqual(['{"path":"a"}', secondArgs]);
      // The guard's own error is never raised, and the turn is served successfully.
      expect(events.some(e => e.type === "error")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use" });
    }
  });

  test("a tool_result whose call id matches no prior tool call is replayed to the CLI unvalidated", async () => {
    // The other half of the ID contract: a RESULT id the client sends back. Nothing on this
    // route matches it against the calls of the turn: `formatMessageForHistory`
    // (src/adapters/coding-agent/protocol.ts:758-763) interpolates `toolCallId` into
    // `TOOL RESULT (call_id: ...)` and stops there — no lookup, no rejection, no orphan
    // conversion, unlike the anthropic adapter's `orphanToolResultText`
    // (src/adapters/anthropic.ts:718). The unmatched result reaches the model as a labelled
    // block. Recorded as observed behavior, NOT as an endorsement.
    const request = parsed({
      context: {
        messages: [
          { role: "user", content: "Read the fixture", timestamp: 0 },
          { role: "assistant", content: [{ type: "toolCall", id: "call_known", name: "read_file", arguments: { path: "fixture.txt" } }], timestamp: 1 },
          { role: "toolResult", toolCallId: "call_unknown", toolName: "read_file", content: "result of a call that never happened", isError: false, timestamp: 2 },
          { role: "toolResult", toolCallId: "call_known", toolName: "a_different_tool", content: "result whose tool name does not match the call", isError: false, timestamp: 3 },
        ],
        tools: [{ name: "read_file", description: "Read a file", parameters: { type: "object" } }],
      },
    });
    const child = fakeChild([
      enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n'),
      enc.encode('{"type":"result","subtype":"success"}\n'),
    ]);
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/opt/homebrew/bin/claude",
      spawn: () => child as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const events = await run(adapter, request);
    const written = child.written.join("");
    // The unmatched id is passed through verbatim, next to the call that DOES match.
    expect(written).toContain("TOOL RESULT (call_id: call_unknown)");
    expect(written).toContain("[Tool call: mcp__opencodex__read_file (call_id: call_known)");
    // Both result bodies reach the CLI, so the model sees the content and not only the labels.
    expect(written).toContain("result of a call that never happened");
    expect(written).toContain("result whose tool name does not match the call");
    // A result whose tool NAME disagrees with the call it claims is not rejected either, and
    // the name is not even rendered: the replay carries the id and the content, nothing else.
    expect(written).toContain("TOOL RESULT (call_id: call_known)");
    expect(written).not.toContain("a_different_tool");
    // And the turn is served: an unmatched result id does not fail the request.
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  test("a tool_use block without an id never becomes a tool call", async () => {
    const stdout = [init, enc.encode(claudeCliToolFrame(0, undefined, CLAUDE_CLI_MCP_TOOL, '{"path":"a"}'))];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, claudeCliToolRequest());
    // A tool_use without an id opens no block: protocol.ts:591 reads the id with
    // `asString(block?.id) ?? ""` and the whole block body is behind `if (id)`. The argument
    // delta that follows therefore has no open block to attribute to, and the strict capture
    // path (armed because this turn has a tool bridge) fails the turn at protocol.ts:570
    // instead of dropping the arguments silently and reporting a successful tool turn.
    const err = events.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err).toMatchObject({ code: "protocol_error", status: 502 });
    expect(String((err as { message: string }).message)).toContain("cannot be attributed to an open tool block");
    expect(events.some(e => e.type === "tool_call_start")).toBe(false);
  });
});

/**
 * The structured-output contract for this route, as established by the source and by the tests
 * below.
 *
 * SUPPORTED:
 *   - a request is served by a headless `claude -p` turn with built-in tools disabled and
 *     user/project/plugin MCP servers excluded (--tools "", --strict-mcp-config,
 *     --setting-sources "") — asserted by the existing argument tests in this file;
 *   - a declared tool catalog reaches the CLI as the isolated capture-only MCP catalog
 *     (--allowedTools + --mcp-config) and its call intent is returned to the client —
 *     asserted by tests/providers/claude-cli-tool-capture.test.ts;
 *   - a supported `text.format` schema is staged as guidance in the private system prompt (never
 *     argv or replay input), final text is buffered until completion, and Core-subset JSON or
 *     json_object output is parsed and validated against the original caller contract;
 *   - invalid or truncated final JSON is reported explicitly: unsupported schemas refuse before
 *     spawn, and non-conforming final output ends with `structured_output_not_conforming`;
 *   - tool-call events stream immediately and a tool-use turn is never validated as a final
 *     answer; the matching caller-owned result turn continues under the same schema.
 *
 * NOT ESTABLISHED, and deliberately left open: whether the Claude Code CLI itself enforces JSON
 * Schema through a native flag at the version this proxy drives. The CLI still receives only
 * prompt guidance; OpenCodex validates the returned JSON itself. The transport/dependency
 * decision stays with @lidge-jun.
 */
describe("claude-cli schema propagation and completion contract (offline)", () => {
  // A distinctive marker so a leaked schema would be visible in argv, in the staged prompt
  // file, and in the replayed stdin frame alike.
  const SCHEMA = {
    type: "object" as const,
    properties: { ocx_schema_probe_marker: { type: "string" } },
    required: ["ocx_schema_probe_marker"],
  };
  const schemaRequest = (overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest => parsed({
    options: { textFormat: { type: "json_schema", name: "probe", schema: SCHEMA } },
    ...overrides,
  });
  const textDelta = (text: string): string => JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  }) + "\n";

  test("the requested schema is staged as guidance, not argv or replay input", async () => {
    // Source trace: `buildArgs` (src/adapters/claude-cli/adapter.ts) reads parsed.modelId and
    // parsed.options.reasoning. options.textFormat is guidance in the private system prompt only,
    // so argv remains byte-identical with and without it.
    const plain = buildArgs(CLAUDE_CLI_PROFILE, parsed(), provider());
    const withSchema = buildArgs(CLAUDE_CLI_PROFILE, schemaRequest(), provider());
    expect(withSchema).toEqual(plain);
    expect(withSchema).not.toContain("--json-schema");
    expect(withSchema).not.toContain("--output-schema");
    expect(withSchema).not.toContain("--schema");
    expect(JSON.stringify(withSchema)).not.toContain("ocx_schema_probe_marker");

    // The staged system-prompt file carries the normalized schema guidance; the replayed
    // stream-json stdin frame does not.
    let promptText = "";
    const child = fakeChild([
      enc.encode(textDelta('{"ocx_schema_probe_marker":"ok"}')),
      enc.encode('{"type":"result","subtype":"success","is_error":false}\n'),
    ]);
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/opt/homebrew/bin/claude",
      spawn: (_command, args) => {
        promptText = readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8");
        return child as unknown as ChildProcess;
      },
      killGraceMs: 20,
    });
    const events = await run(adapter, schemaRequest());
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(promptText).toContain("[Structured output contract]");
    expect(promptText).toContain(JSON.stringify(normalizeAnthropicOutputSchema(SCHEMA)));
    expect(child.written.join("")).not.toContain("ocx_schema_probe_marker");
  });

  test("schema-violating final output becomes structured_output_not_conforming without releasing text", async () => {
    const payload = '{"answer":"42"}';
    const stdout = [
      enc.encode('{"type":"system","subtype":"init"}\n'),
      enc.encode(textDelta(payload)),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, schemaRequest());
    expect(payload).not.toContain("ocx_schema_probe_marker");
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "done" || e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "incomplete",
      reason: "structured_output_not_conforming",
      retryable: false,
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    });
  });

  test("a streamed completion emits one text_delta per CLI delta after validation", async () => {
    const stdout = [
      enc.encode('{"type":"system","subtype":"init"}\n'),
      enc.encode(textDelta('{"answer":')),
      enc.encode(textDelta('"42"}')),
      // The CLI also sends the complete assistant message it already streamed. It must not
      // produce a second copy of the text.
      enc.encode(JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: '{"answer":"42"}' }],
          stop_reason: "stop",
          usage: { input_tokens: 4, output_tokens: 2 },
        },
      }) + "\n"),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed({
      options: { textFormat: { type: "json_schema", name: "answer", schema: {
        type: "object", properties: { answer: { type: "string" } }, required: ["answer"],
      } } },
    }));
    // The streamed path is the primary one; the complete-assistant fallback only runs when no
    // partial delta was seen. Two CLI deltas therefore mean two client-visible deltas, and
    // the fallback frame does not add a third copy of the same text.
    const deltas = events.filter(e => e.type === "text_delta");
    expect(deltas.map(e => (e as { text: string }).text)).toEqual(['{"answer":', '"42"}']);
    expect(events.map(e => e.type)).toEqual(["heartbeat", "heartbeat", "text_delta", "text_delta", "done"]);
  });

  test("tool-call events captured before a truncated final frame remain intact", async () => {
    const stdout = [
      enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n'),
      enc.encode(claudeCliToolFrame(0, "tu_1", CLAUDE_CLI_MCP_TOOL, '{"path":"a"}')),
      // The turn dies at EOF: a final frame that was cut off mid-write.
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":5,'),
    ];
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, claudeCliToolRequest());
    // The truncated frame is reported, but the call captured before it is not discarded: the
    // client still learns which tool was asked for and with which arguments, so it can execute
    // it and return the result.
    const starts = events.filter(e => e.type === "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: "tool_call_start", id: "tu_1", name: "read_file" });
    expect(events.filter(e => e.type === "tool_call_delta").map(e => (e as { arguments: string }).arguments))
      .toEqual(['{"path":"a"}']);
    expect(events.filter(e => e.type === "tool_call_end")).toHaveLength(1);
    const err = events.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err).toMatchObject({ code: "protocol_error", status: 502 });
    expect(String((err as { message: string }).message)).toContain("Malformed stream-json frame received from coding-agent CLI");
  });

  test("a caller-owned tool catalog and its results are unaffected by a requested schema", async () => {
    let capturedArgs: string[] = [];
    let promptText = "";
    const child = fakeChild([
      enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n'),
      enc.encode(textDelta('{"ocx_schema_probe_marker":"staged"}')),
      enc.encode('{"type":"result","subtype":"success","is_error":false}\n'),
    ]);
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/opt/homebrew/bin/claude",
      spawn: (_command, args) => {
        capturedArgs = [...args];
        promptText = readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8");
        return child as unknown as ChildProcess;
      },
      killGraceMs: 20,
    });
    const events = await run(adapter, claudeCliToolRequest({
      options: { textFormat: { type: "json_schema", name: "probe", schema: SCHEMA } },
      context: {
        messages: [
          { role: "user", content: "Read the fixture", timestamp: 0 },
          { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "fixture.txt" } }], timestamp: 1 },
          { role: "toolResult", toolCallId: "call_1", toolName: "read_file", content: "the executed result", isError: false, timestamp: 2 },
        ],
        tools: [{ name: "read_file", description: "Read a file", parameters: { type: "object" } }],
      },
    }));
    // The catalog still reaches the CLI exactly as it does without a schema...
    expect(capturedArgs[capturedArgs.indexOf("--tools") + 1]).toBe("");
    expect(capturedArgs).toContain("--strict-mcp-config");
    expect(capturedArgs).toContain("--allowedTools");
    expect(capturedArgs).toContain("--mcp-config");
    // ...and the schema reaches only the staged system prompt: never argv or the replayed stdin
    // frame, even when the history carries the call and the executed result. The guidance sits
    // after the replay contract and before the tool-bridge block.
    expect(JSON.stringify(capturedArgs)).not.toContain("ocx_schema_probe_marker");
    expect(promptText).toContain(JSON.stringify(normalizeAnthropicOutputSchema(SCHEMA)));
    expect(promptText.indexOf(CLAUDE_REPLAY_SYSTEM_PROMPT)).toBeLessThan(promptText.indexOf("[Structured output contract]"));
    expect(promptText.indexOf("[Structured output contract]")).toBeLessThan(promptText.indexOf("Your built-in tools and user-configured MCP servers are disabled."));
    const written = child.written.join("");
    expect(written).not.toContain("ocx_schema_probe_marker");
    expect(written).toContain("TOOL RESULT (call_id: call_1)");
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
  });

  test("the shared capture-only MCP flow tells the CLI that built-in tools and user MCP servers are disabled", async () => {
    let promptText = "";
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/opt/homebrew/bin/claude",
      spawn: (_command, args) => {
        promptText = readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8");
        return fakeChild([
          enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n'),
          enc.encode('{"type":"result","subtype":"success","is_error":false}\n'),
        ]) as unknown as ChildProcess;
      },
      killGraceMs: 20,
    });
    await run(adapter, claudeCliToolRequest());
    // The argv half of the capture-only contract is covered by the existing argument tests
    // (--tools "", --strict-mcp-config, no permission bypass). The prompt half is this line:
    // the turn also tells the CLI, in the instructions it actually reads, that it has no
    // built-in tools and no user-configured MCP servers.
    expect(promptText).toContain("Your built-in tools and user-configured MCP servers are disabled.");
    expect(promptText).toContain("The MCP process captures call intent only.");
  });
});

const textDelta = (text: string): string =>
  JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }) + "\n";

describe("Issue #6469 — offline fixtures", () => {
  const systemInit = enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n');
  const schema = {
    type: "object",
    properties: { ocx_schema_probe_marker: { type: "string" } },
    required: ["ocx_schema_probe_marker"],
  };

  test("1. tool-use round trip: tool request, matching result, plain JSON final output", async () => {
    const firstChild = fakeChild([
      systemInit,
      enc.encode(claudeCliToolFrame(0, "tu_1", CLAUDE_CLI_MCP_TOOL, '{"path":"a"}')),
      enc.encode('{"type":"stream_event","event":{"type":"message_stop"}}\n'),
    ]);
    const child = fakeChild([
      systemInit,
      enc.encode(textDelta('{"answer":"42"}')),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ]);
    let spawned = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => (++spawned === 1 ? firstChild : child) as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude", killGraceMs: 20,
    });
    const request = claudeCliToolRequest({ options: { textFormat: {
      type: "json_schema", name: "answer", schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
    } } });
    const events = await run(adapter, request);
    const starts = events.filter(e => e.type === "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: "tool_call_start", id: "tu_1", name: "read_file" });
    expect(events.filter(e => e.type === "tool_call_delta").map(e => (e as { arguments: string }).arguments))
      .toEqual(['{"path":"a"}']);
    expect(events.filter(e => e.type === "tool_call_end")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
    expect(events.some(event => event.type === "error")).toBe(false);
    const call = starts[0]!;
    const argumentsJson = events.filter(e => e.type === "tool_call_delta").map(e => e.arguments).join("");
    const continued = await run(adapter, { ...request, context: { ...request.context, messages: [
      ...request.context.messages,
      { role: "assistant", content: [{ type: "toolCall", id: call.id, name: call.name, arguments: JSON.parse(argumentsJson) }], timestamp: 1 },
      { role: "toolResult", toolCallId: call.id, toolName: call.name, content: "fixture contents: 42", isError: false, timestamp: 2 },
    ] } });
    const finalText = continued.filter(e => e.type === "text_delta").map(e => e.text).join("");
    expect(finalText).toBe('{"answer":"42"}');
    expect(JSON.parse(finalText)).toEqual({ answer: "42" });
    expect(spawned).toBe(2);
    expect(child.written.join("")).toContain("TOOL RESULT (call_id: tu_1)");
    expect(child.written.join("")).toContain("fixture contents: 42");
    expect(continued.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
    expect(continued.some(event => event.type === "error")).toBe(false);
  });

  test("2. tool-free control: normal final output without tool continuation", async () => {
    const events = await run(adapterWith([
      enc.encode('{"type":"system","subtype":"init"}\n'),
      enc.encode(textDelta("hello world")),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":3,"output_tokens":2}}\n'),
    ]), parsed());
    expect(events.filter(e => e.type === "tool_call_start")).toEqual([]);
    expect(events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join("")).toBe("hello world");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
  });

  test("3. refusal: model refusal surfaces as an error, not fabricated output", async () => {
    const events = await run(adapterWith([
      enc.encode('{"type":"result","subtype":"success","is_error":true,"result":"refusal","usage":{"input_tokens":2,"output_tokens":0}}\n'),
    ]), parsed());
    const err = events.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err).toMatchObject({ type: "error", message: "refusal" });
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
  });

  test("4a. invalid output: malformed JSON line surfaces protocol error", async () => {
    const events = await run(adapterWith([
      enc.encode("not-json\n"),
    ]), parsed());
    const err = events.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err).toMatchObject({ code: "protocol_error" });
  });

  test("4b. truncated output: incomplete final frame reports protocol error", async () => {
    const events = await run(adapterWith([
      enc.encode('{"type":"result","subtype":"success"'),
    ]), parsed());
    const err = events.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err).toMatchObject({ code: "protocol_error" });
  });

  test("5. supported schema validates a plain JSON object payload", async () => {
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema: { type: "object" } } } });
    const stdout = [
      systemInit,
      enc.encode(textDelta('{"answer":"42"}')),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    expect(events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join("")).toBe('{"answer":"42"}');
    expect(events.some(e => e.type === "done")).toBe(true);
  });

  test("5b. invalid model JSON ends structured output as structured_output_not_conforming", async () => {
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema: { type: "object" } } } });
    const invalidModelText = "not-json";
    const stdout = [
      systemInit,
      enc.encode(textDelta(invalidModelText)),
      enc.encode('{"type":"result","subtype":"success","is_error":false}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "done" || e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
  });

  test("6a. call-ID negative: orphaned tool-result ID is replayed by adapter", async () => {
    const child = fakeChild([
      systemInit,
      enc.encode('{"type":"result","subtype":"success","is_error":false}\n'),
    ], { exitCode: 0 });
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => child as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, claudeCliToolRequest({
      context: {
        messages: [
          { role: "user", content: "Read the fixture", timestamp: 0 },
          { role: "toolResult", toolCallId: "nonexistent-id", toolName: "read_file", content: "orphan result", isError: false, timestamp: 1 },
        ],
        tools: [{ name: "read_file", description: "Read a file", parameters: { type: "object" } }],
      },
    }));
    expect(events.filter(e => e.type === "tool_call_start")).toEqual([]);
    const writtenText = child.written.map(w => w.toString()).join("");
    expect(writtenText).toContain("nonexistent-id");
    expect(events.some(e => e.type === "done")).toBe(true);
  });

  test("6b. call-ID negative: mismatched tool-result identifier stays intact", async () => {
    const child = fakeChild([
      systemInit,
      enc.encode(claudeCliToolFrame(0, "tu_1", CLAUDE_CLI_MCP_TOOL, '{"path":"a"}')),
      enc.encode(textDelta('{"answer":"ok"}')),
      enc.encode('{"type":"stream_event","event":{"type":"message_stop"}}\n'),
      enc.encode('{"type":"result","subtype":"success","is_error":false}\n'),
    ]);
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => child as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude", killGraceMs: 20,
    });
    const events = await run(adapter, claudeCliToolRequest({
      context: {
        messages: [
          { role: "user", content: "Read the fixture", timestamp: 0 },
          { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "fixture.txt" } }], timestamp: 1 },
          { role: "toolResult", toolCallId: "call_2", toolName: "read_file", content: "mismatched", isError: false, timestamp: 2 },
        ],
        tools: [{ name: "read_file", description: "Read a file", parameters: { type: "object" } }],
      },
    }));
    const starts = events.filter(e => e.type === "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: "tool_call_start", id: "tu_1", name: "read_file" });
    const written = child.written.join("");
    expect(written).toContain("call_1");
    expect(written).toContain("TOOL RESULT (call_id: call_2)");
    expect(written).toContain("mismatched");
    expect(events.some(event => event.type === "error")).toBe(false);
  });

  test("7. cancellation: abort terminates CLI and cleans up staged input", async () => {
    const child = fakeChild([enc.encode(textDelta("partial text"))], { emitClose: false });
    const abort = new AbortController();
    let promptFile = "";
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: (_command, args) => {
        promptFile = args[args.indexOf("--system-prompt-file") + 1]!;
        expect(existsSync(promptFile)).toBe(true);
        return child as unknown as ChildProcess;
      },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(parsed(), incoming(abort.signal), event => {
      events.push(event);
      if (event.type === "text_delta") abort.abort();
    });
    expect(child.killed).toBe(true);
    expect(abort.signal.aborted).toBe(true);
    expect(events.filter(event => event.type === "text_delta")).toEqual([{ type: "text_delta", text: "partial text" }]);
    expect(events.find(event => event.type === "error")).toMatchObject({
      type: "error", message: "Claude Code turn was aborted.", retryable: false,
    });
    expect(events.some(event => event.type === "done")).toBe(false);
    expect(child.stdin.destroyed).toBe(true);
    expect(promptFile).not.toBe("");
    expect(existsSync(promptFile)).toBe(false);
  });

  test("sub-check: tool-call events emitted immediately, not lost to buffering", async () => {
    const child = fakeChild([], { emitClose: false });
    child.stdout = new Readable({ read() {} });
    child.stdout.push(systemInit);
    child.stdout.push(enc.encode(claudeCliToolFrame(0, "tu_1", CLAUDE_CLI_MCP_TOOL, '{"path":"a"}')));
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => child as unknown as ChildProcess,
      which: () => "/opt/homebrew/bin/claude", killGraceMs: 20,
    });
    const events: AdapterEvent[] = [];
    let toolSeen!: () => void;
    const observed = new Promise<void>(resolve => { toolSeen = resolve; });
    let completed = false;
    const turn = adapter.runTurn!(claudeCliToolRequest(), incoming(), event => {
      events.push(event);
      if (event.type === "tool_call_end") toolSeen();
    }).then(() => { completed = true; });
    try {
      await Promise.race([observed, turn.then(() => { throw new Error("turn completed before the tool callback"); })]);
      expect(completed).toBe(false);
      expect(events.some(event => event.type === "done")).toBe(false);
    } finally {
      child.stdout.push(enc.encode('{"type":"stream_event","event":{"type":"message_stop"}}\n'));
      child.stdout.push(enc.encode('{"type":"result","subtype":"success","is_error":false}\n'));
      child.stdout.push(null);
      child.exitCode = 0;
      child.emit("close", 0);
      await turn;
    }
    const starts = events.filter(e => e.type === "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: "tool_call_start", id: "tu_1", name: "read_file" });
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(events.some(event => event.type === "error")).toBe(false);
  });

  test("sub-check: cleanup on success — prompt temp file removed", async () => {
    let promptFile = "";
    const child = fakeChild([enc.encode('{"type":"result","subtype":"success","is_error":false}\n')], { exitCode: 0 });
    const adapter = createClaudeCliAdapter(provider(), {
      which: () => "/opt/homebrew/bin/claude",
      spawn: (_cmd, args) => { promptFile = args[args.indexOf("--system-prompt-file") + 1]!; return child as unknown as ChildProcess; },
      killGraceMs: 20,
    });
    await run(adapter, parsed());
    expect(promptFile).not.toBe("");
    expect(existsSync(promptFile)).toBe(false);
  });

  test("8a. valid Core JSON instance is validated then surfaced as text", async () => {
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema } } });
    const validInstance = JSON.stringify({ ocx_schema_probe_marker: "present" });
    const stdout = [
      systemInit,
      enc.encode(textDelta(validInstance)),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    const text = events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join("");
    expect(text).toBe(validInstance);
    expect(JSON.parse(text)).toEqual({ ocx_schema_probe_marker: "present" });
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
  });

  test("9. enum/const constraints reject violating output as structured_output_not_conforming", async () => {
    const enumSchema = {
      type: "object",
      properties: {
        status: { type: "string", enum: ["ok", "fail"] },
        code: { type: "string", const: "exact" },
      },
      required: ["status", "code"],
    };
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema: enumSchema } } });
    const violating = JSON.stringify({ status: "not-allowed", code: "wrong" });
    const stdout = [
      systemInit,
      enc.encode(textDelta(violating)),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "done" || e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
  });

  test("10. additionalProperties:false rejects extra properties", async () => {
    const strictSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema: strictSchema } } });
    const withExtra = JSON.stringify({ answer: "42", extra: "should-not-matter" });
    const stdout = [
      systemInit,
      enc.encode(textDelta(withExtra)),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "done" || e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
  });

  test("11. missing schema field is refused before CLI spawn", async () => {
    const noSchema = parsed({ options: { textFormat: { type: "json_schema", name: "probe" } } });
    let spawns = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => { spawns++; return fakeChild([]) as unknown as ChildProcess; },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, noSchema);
    expect(spawns).toBe(0);
    expect(events).toEqual([expect.objectContaining({
      type: "error", status: 400, errorType: "invalid_request_error",
      code: "structured_output_schema_invalid", retryable: false,
    })]);
    expect((events[0] as { message: string }).message).toContain("requires a schema object");
  });

  test("12. metadata/title-only schema still enforces its declared root type", async () => {
    const titleOnly = {
      type: "object",
      title: "Probe",
      description: "Only metadata, no constraints",
    };
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema: titleOnly } } });
    const unconstrained = JSON.stringify("goes");
    const stdout = [
      systemInit,
      enc.encode(textDelta(unconstrained)),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "done" || e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
  });

  test("13. unsupported/out-of-subset keywords are refused before CLI spawn", async () => {
    const weirdSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      if: { properties: { answer: { const: "a" } } },
      then: { properties: { answer: { const: "b" } } },
    };
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema: weirdSchema } } });
    let spawns = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => { spawns++; return fakeChild([]) as unknown as ChildProcess; },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, schemaRequest);
    expect(spawns).toBe(0);
    expect(events).toEqual([expect.objectContaining({
      type: "error", status: 400, errorType: "invalid_request_error",
      code: "structured_output_schema_invalid", retryable: false,
    })]);
    expect((events[0] as { message: string }).message).toContain("unsupported keyword");
  });

  test("14. strict:true on an uncertifiable schema is refused before CLI spawn", async () => {
    const uncertifiable = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    };
    expect(satisfiesOpenAiStrictSchema(uncertifiable)).toBe(false);
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema: uncertifiable, strict: true } } });
    let spawns = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      spawn: () => { spawns++; return fakeChild([]) as unknown as ChildProcess; },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    });
    const events = await run(adapter, schemaRequest);
    expect(spawns).toBe(0);
    expect(events).toEqual([expect.objectContaining({
      type: "error", status: 400, errorType: "invalid_request_error",
      code: "structured_output_schema_invalid", retryable: false,
    })]);
    expect((events[0] as { message: string }).message).toContain("strict mode");
  });

  test("15. oversized output ends as structured_output_not_conforming", async () => {
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema } } });
    const big = JSON.stringify({ ocx_schema_probe_marker: "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes) });
    const stdout = [
      systemInit,
      enc.encode(textDelta(big)),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "done" || e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
  });

  test("16. deeply nested JSON output ends as structured_output_not_conforming", async () => {
    const schemaRequest = parsed({ options: { textFormat: { type: "json_schema", name: "probe", schema } } });
    let nested: any = { value: "leaf" };
    for (let i = 0; i < 200; i++) nested = { wrapper: nested };
    const deep = JSON.stringify(nested);
    const stdout = [
      systemInit,
      enc.encode(textDelta(deep)),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n'),
    ];
    const events = await run(adapterWith(stdout), schemaRequest);
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "done" || e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
  });

  test("17. tool turn with no final text — done with stopReason tool_use, no text_delta", async () => {
    const stdout = [
      systemInit,
      enc.encode(claudeCliToolFrame(0, "tu_1", CLAUDE_CLI_MCP_TOOL, '{"path":"a"}')),
      enc.encode('{"type":"stream_event","event":{"type":"message_stop"}}\n'),
      enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":0}}\n'),
    ];
    const events = await run(adapterWith(stdout), claudeCliToolRequest());
    const starts = events.filter(e => e.type === "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: "tool_call_start", id: "tu_1", name: "read_file" });
    expect(events.filter(e => e.type === "text_delta")).toEqual([]);
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use" });
  });

  test("18. terminal failure before complete output — is_error result ends turn with error", async () => {
    const stdout = [
      systemInit,
      enc.encode(textDelta("partial")),
      enc.encode('{"type":"result","subtype":"success","is_error":true,"result":"model refused","usage":{"input_tokens":4,"output_tokens":1}}\n'),
    ];
    const events = await run(adapterWith(stdout), parsed());
    const text = events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join("");
    expect(text).toBe("partial");
    const err = events.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err).toMatchObject({ message: "model refused" });
    expect(events.some(e => e.type === "done")).toBe(false);
  });

  test("19. failure order — protocol error after tool calls does not replay or erase exposed calls", async () => {
    let spawnCount = 0;
    const stdout = [
      systemInit,
      enc.encode(claudeCliToolFrame(0, "tu_1", CLAUDE_CLI_MCP_TOOL, '{"path":"a"}')),
      enc.encode(claudeCliToolFrame(1, "tu_2", CLAUDE_CLI_MCP_TOOL, '{"path":"b"}')),
      enc.encode("not-json\n"),
    ];
    const events = await run(createClaudeCliAdapter(provider(), {
      spawn: () => { spawnCount++; return fakeChild(stdout, { exitCode: 0 }) as unknown as ChildProcess; },
      which: () => "/opt/homebrew/bin/claude",
      killGraceMs: 20,
    }), claudeCliToolRequest());
    const starts = events.filter(e => e.type === "tool_call_start");
    expect(starts).toHaveLength(2);
    expect(starts.map(e => (e as { id: string }).id)).toEqual(["tu_1", "tu_2"]);
    expect(events.filter(e => e.type === "tool_call_delta").map(e => (e as { arguments: string }).arguments))
      .toEqual(['{"path":"a"}', '{"path":"b"}']);
    expect(events.filter(e => e.type === "tool_call_end")).toHaveLength(2);
    expect(events.filter(e => e.type === "tool_call_start" || e.type === "tool_call_delta"
      || e.type === "tool_call_end" || e.type === "error").map(e => e.type)).toEqual([
      "tool_call_start", "tool_call_delta", "tool_call_end",
      "tool_call_start", "tool_call_delta", "tool_call_end", "error",
    ]);
    const err = events.find(e => e.type === "error");
    expect(err).toBeDefined();
    expect(err).toMatchObject({ code: "protocol_error" });
    expect(events.some(e => e.type === "done")).toBe(false);
    expect(spawnCount).toBe(1);
  });
});

function adapterWith(stdout: Uint8Array[], exitCode = 0): ReturnType<typeof createClaudeCliAdapter> {
  return createClaudeCliAdapter(provider(), {
    spawn: () => fakeChild(stdout, { exitCode }) as unknown as ChildProcess,
    which: () => "/opt/homebrew/bin/claude",
    killGraceMs: 20,
  });
}
