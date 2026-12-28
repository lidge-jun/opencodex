import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  createClaudeCliProfile,
  listClaudeCliProfiles,
  type ClaudeCliAccountProfile,
} from "../../src/adapters/claude-cli/account-profiles";
import {
  classifyClaudeFailoverError,
  getClaudeProfileRuntimeHealth,
  isClaudeProfileCooledDown,
  noteClaudeProfileTurnSucceeded,
  resetClaudeAccountPoolStateForTests,
  selectClaudeCliCandidateProfiles,
} from "../../src/adapters/claude-cli/account-pool";
import { createClaudeCliAdapter } from "../../src/adapters/claude-cli/adapter";
import { setClaudeDelegationEnvStateForTests } from "../../src/adapters/claude-cli/delegation";
import { namedClaudeProfileAuthority } from "../../src/adapters/claude-cli/profile-identity";
import { claudeLoginCommand } from "../../src/adapters/claude-cli/login-command";
import { CLAUDE_CLI_PROFILE } from "../../src/adapters/claude-cli/profiles";
import {
  claimClaudeSession,
  clearClaudeCliSessionsForTests,
  getClaudeSessionHistory,
  getClaudeSessionProfileName,
  keepClaudeFallbackHistory,
  keepClaudeSession,
  retireClaudeSessionsForProfile,
  type LiveClaudeHandle,
} from "../../src/adapters/claude-cli/session-pool";
import { hashCanonicalClaudeMessage } from "../../src/adapters/claude-cli/stable-replay";
import { resetClaudeToolCallOwnersForTests } from "../../src/adapters/claude-cli/tool-call-owners";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../../src/lib/errors";
import { CODEX_TEXT_GUARDED_BUDGET_POLICY, createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import {
  clearClaudeProfileUsageMemoryForTests,
  peekClaudeProfileUsageObservation,
  saveClaudeProfileUsageSnapshot,
} from "../../src/providers/claude-cli-usage-state";
import { handleClaudeCliAccounts } from "../../src/server/management/claude-cli-account-routes";
import { handleManagementAPI } from "../../src/server/management-api";
import type { ManagementContext } from "../../src/server/management/context";
import type { AdapterEvent, OcxConfig, OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let workDir: string;
let configDir: string;
let defaultClaudeHome: string;
let profileStatePath: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ocx-claude-failover-"));
  configDir = join(workDir, "ocx-home");
  defaultClaudeHome = join(workDir, "default-claude");
  profileStatePath = join(configDir, "claude-cli-profile-quotas.json");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(defaultClaudeHome, { recursive: true, mode: 0o700 });
  resetClaudeAccountPoolStateForTests();
  resetClaudeToolCallOwnersForTests();
  clearClaudeProfileUsageMemoryForTests();
  setClaudeDelegationEnvStateForTests();
});

afterEach(async () => {
  await clearClaudeCliSessionsForTests();
  resetClaudeAccountPoolStateForTests();
  resetClaudeToolCallOwnersForTests();
  clearClaudeProfileUsageMemoryForTests();
  setClaudeDelegationEnvStateForTests();
  removeTreeWithRetry(workDir);
});

function fakeChild(lines: Record<string, unknown>[], exitCode = 0): ChildProcess {
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  (proc as unknown as Record<string, unknown>).stdin = stdin;
  (proc as unknown as Record<string, unknown>).stdout = stdout;
  (proc as unknown as Record<string, unknown>).stderr = stderr;
  (proc as unknown as Record<string, unknown>).pid = 42424;
  (proc as unknown as Record<string, unknown>).exitCode = null;
  (proc as unknown as Record<string, unknown>).kill = () => true;

  stdin.on("finish", () => {
    for (const frame of lines) {
      stdout.write(JSON.stringify(frame) + "\n");
    }
    stdout.end();
    stderr.end();
    (proc as unknown as Record<string, unknown>).exitCode = exitCode;
    queueMicrotask(() => {
      proc.emit("exit", exitCode, null);
      proc.emit("close", exitCode, null);
    });
  });
  return proc;
}

function makeParsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "claude-sonnet-5",
    context: {
      messages: [{ role: "user", content: "Hello", timestamp: 1 }],
    },
    options: {},
    ...overrides,
  } as OcxParsedRequest;
}

function makeIncoming() {
  return {
    headers: new Headers(),
    translatorBudget: createTranslatorBudget(),
  };
}

function makeProvider(): OcxProviderConfig {
  return {
    adapter: "claude-cli",
    baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl,
  } as OcxProviderConfig;
}

function makeProfile(name: string, dir?: string): ClaudeCliAccountProfile {
  return {
    name,
    isDefault: name === "default",
    ...(dir ? { configDir: dir } : {}),
    authority: dir && existsSync(dir) ? namedClaudeProfileAuthority(configDir, name, dir) : `auth:${name}`,
    identity: {},
    displayLabel: name,
    hasLocalCredentials: true,
  };
}

describe("multi-account selection strategies & zero-output same-turn failover", () => {
  test("pool strategies: sticky-cache, round-robin, least-used, and pinned", () => {
    const p1 = makeProfile("default");
    const p2 = makeProfile("account-2", join(workDir, "p2"));
    const p3 = makeProfile("account-3", join(workDir, "p3"));
    const profiles = [p1, p2, p3];

    // sticky-cache prefers last succeeded profile
    noteClaudeProfileTurnSucceeded("account-2");
    const sticky = selectClaudeCliCandidateProfiles({
      configDir, profileStatePath, profiles, strategy: "sticky-cache", selectedProfile: "default",
    });
    expect(sticky.candidates.map(p => p.name)).toEqual(["account-2", "default", "account-3"]);

    // round-robin cycles starting profile per turn
    const rr1 = selectClaudeCliCandidateProfiles({ configDir, profileStatePath, profiles, strategy: "round-robin" });
    const rr2 = selectClaudeCliCandidateProfiles({ configDir, profileStatePath, profiles, strategy: "round-robin" });
    const rr3 = selectClaudeCliCandidateProfiles({ configDir, profileStatePath, profiles, strategy: "round-robin" });
    expect([rr1.candidates[0]!.name, rr2.candidates[0]!.name, rr3.candidates[0]!.name])
      .toEqual(["default", "account-2", "account-3"]);

    // least-used chooses lowest max applicable utilization
    const now = Date.now();
    saveClaudeProfileUsageSnapshot(profileStatePath, "default", {
      identity: "id-1", checkedAt: now, quota: { fiveHourPercent: 85, weeklyPercent: 40, updatedAt: now },
    });
    saveClaudeProfileUsageSnapshot(profileStatePath, "account-2", {
      identity: "id-2", checkedAt: now, quota: { fiveHourPercent: 20, weeklyPercent: 75, updatedAt: now },
    });
    saveClaudeProfileUsageSnapshot(profileStatePath, "account-3", {
      identity: "id-3", checkedAt: now, quota: { fiveHourPercent: 15, weeklyPercent: 30, updatedAt: now },
    });
    const least = selectClaudeCliCandidateProfiles({
      configDir, profileStatePath, profiles, strategy: "least-used", modelId: "claude-sonnet-5",
    });
    expect(least.candidates.map(p => p.name)).toEqual(["account-3", "account-2", "default"]);

    // pinned strictly emits one candidate and disables failover
    const pinned = selectClaudeCliCandidateProfiles({
      configDir, profileStatePath, profiles, strategy: "pinned", selectedProfile: "account-2",
    });
    expect(pinned.candidates.map(p => p.name)).toEqual(["account-2"]);
    expect(pinned.canFailover).toBe(false);
  });

  test("fails over to next profile on zero-output 429 and passes isolated CLAUDE_CONFIG_DIR", async () => {
    const dir2 = join(workDir, "p2");
    const dir3 = join(workDir, "p3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];

    const spawnedConfigDirs: Array<string | undefined> = [];
    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: (_cmd, _args, options) => {
        const cfgDir = options?.env?.CLAUDE_CONFIG_DIR;
        spawnedConfigDirs.push(cfgDir);
        if (cfgDir === dir2) {
          return fakeChild([
            { type: "result", subtype: "error", is_error: true, result: "You've hit your 5-hour limit · resets 3pm (UTC)" },
          ]);
        }
        return fakeChild([
          { type: "assistant", message: { id: "msg_ok", content: [{ type: "text", text: "Recovered on account-3!" }] } },
          { type: "result", subtype: "success", is_error: false, result: "Recovered on account-3!" },
        ]);
      },
    });

    const events: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed(), makeIncoming(), event => events.push(event));

    expect(spawnedConfigDirs).toEqual([dir2, dir3]);
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join(""))
      .toBe("Recovered on account-3!");
    expect(events.some(e => e.type === "done")).toBe(true);
  });

  test("structured output uses a fresh emitter per attempt so Account B output is never swallowed", async () => {
    const dir2 = join(workDir, "s2");
    const dir3 = join(workDir, "s3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];

    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: (_cmd, _args, options) => {
        if (options?.env?.CLAUDE_CONFIG_DIR === dir2) {
          return fakeChild([
            { type: "result", subtype: "error", is_error: true, result: "Not logged in · Please run /login" },
          ]);
        }
        return fakeChild([
          { type: "assistant", message: { id: "msg_json", content: [{ type: "text", text: "{\"ok\":true}" }] } },
          { type: "result", subtype: "success", is_error: false, result: "{\"ok\":true}" },
        ]);
      },
    });

    const events: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed({
        options: {
          textFormat: {
            type: "json_schema",
            name: "result_schema",
            strict: true,
            schema: {
              type: "object",
              properties: { ok: { type: "boolean" } },
              required: ["ok"],
              additionalProperties: false,
            },
          },
        },
      }),
      makeIncoming(),
      event => events.push(event),
    );

    expect(events.some(e => e.type === "error")).toBe(false);
    expect(events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join(""))
      .toBe("{\"ok\":true}");
    expect(events.some(e => e.type === "done")).toBe(true);
  });

  test("NEVER switches mid-stream after text_delta has been emitted", async () => {
    const dir2 = join(workDir, "m2");
    const dir3 = join(workDir, "m3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];

    let spawns = 0;
    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: () => {
        spawns++;
        return fakeChild([
          { type: "assistant", message: { id: "msg_partial", content: [{ type: "text", text: "Partial answer..." }] } },
          { type: "result", subtype: "error", is_error: true, result: "You've hit your 5-hour limit · resets 3pm (UTC)" },
        ]);
      },
    });

    const events: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed(), makeIncoming(), event => events.push(event));

    expect(spawns).toBe(1);
    expect(events.some(e => e.type === "text_delta")).toBe(true);
    expect(events.some(e => e.type === "error" && e.status === 429)).toBe(true);
  });

  test("NEVER switches accounts on a tool-result continuation turn", async () => {
    const dir2 = join(workDir, "t2");
    const dir3 = join(workDir, "t3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];

    let spawns = 0;
    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: () => {
        spawns++;
        return fakeChild([
          { type: "result", subtype: "error", is_error: true, result: "You've hit your 5-hour limit · resets 3pm (UTC)" },
        ]);
      },
    });

    const toolResultMessages: OcxMessage[] = [
      { role: "user", content: "Run check", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "check", arguments: {} }], timestamp: 2 },
      { role: "toolResult", toolCallId: "call_1", toolName: "check", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
    ];
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed({ context: { messages: toolResultMessages } }), makeIncoming(), event => events.push(event));

    expect(spawns).toBe(1);
    expect(events.some(e => e.type === "error" && e.status === 429)).toBe(true);
  });

  test("classifyClaudeFailoverError never treats send_budget_exhausted as provider 429", () => {
    expect(classifyClaudeFailoverError({
      type: "error",
      status: 429,
      code: SEND_BUDGET_EXHAUSTED_CODE,
      message: "Request send budget exhausted",
    })).toBeNull();
    expect(classifyClaudeFailoverError({
      type: "error",
      status: 429,
      code: "rate_limit_exceeded",
      message: "Rate limit exceeded",
    })).toBe("quota");
    expect(classifyClaudeFailoverError({
      type: "error",
      status: 401,
      code: "claude_cli_not_logged_in",
      message: "Not logged in",
    })).toBe("auth");
  });

  test("session-pool isolates persistent sessions by profileName and retires one profile cleanly", async () => {
    const controller = new AbortController();
    const owner = { key: "owner-1", signal: controller.signal };
    const msg: OcxMessage = { role: "user", content: "Hi", timestamp: 1 };
    let released = false;
    const live: LiveClaudeHandle = {
      isAlive: () => !released,
      supportsInterruptCancelQueued: () => false,
      release: async () => { released = true; },
      whenClosed: async () => {},
    };
    const fpA = {
      modelId: "claude-sonnet-5",
      effort: "high",
      thinkingKey: "t",
      systemKey: "s",
      toolsKey: "tools",
      envKey: "env-a",
      profileName: "account-2",
    };
    keepClaudeSession(owner, {
      sessionId: "sess-a",
      fingerprint: fpA,
      expectedHashes: [hashCanonicalClaudeMessage(msg)],
      workspace: { dir: join(workDir, "ws-a"), promptFile: "p", remove: async () => {} },
      live,
    });

    // Different profileName must NOT claim Profile A's session!
    const mismatch = claimClaudeSession(owner, { ...fpA, profileName: "account-3" }, [
      msg,
      { role: "user", content: "Followup", timestamp: 2 },
    ]);
    expect(mismatch).toBeUndefined();

    // Re-keep and verify retireClaudeSessionsForProfile reaps it immediately.
    released = false;
    keepClaudeSession(owner, {
      sessionId: "sess-a2",
      fingerprint: fpA,
      expectedHashes: [hashCanonicalClaudeMessage(msg)],
      workspace: { dir: join(workDir, "ws-a2"), promptFile: "p", remove: async () => {} },
      live,
    });
    await retireClaudeSessionsForProfile("account-2");
    expect(released).toBe(true);
  });

  test("5-hour exhaustion cools only until 5h reset, not an unexhausted weekly reset", () => {
    const now = 1_750_000_000_000;
    const fiveHourReset = now + 30_000;
    const weeklyReset = now + 144 * 3_600_000;
    saveClaudeProfileUsageSnapshot(profileStatePath, "account-2", {
      identity: "id-2",
      checkedAt: now,
      status: "quota_exhausted",
      quota: {
        fiveHourPercent: 100,
        fiveHourResetAt: fiveHourReset,
        weeklyPercent: 30,
        weeklyResetAt: weeklyReset,
        updatedAt: now,
      },
    });
    const health = getClaudeProfileRuntimeHealth("account-2", now, profileStatePath);
    expect(health.cooldownUntil).toBe(fiveHourReset);
    expect(isClaudeProfileCooledDown("account-2", fiveHourReset + 1_000, profileStatePath)).toBe(false);
  });

  test("Opus-only exhaustion skips Account A for Opus while leaving Sonnet available on Account A", async () => {
    const dir2 = join(workDir, "op2");
    const dir3 = join(workDir, "op3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];
    const now = Date.now();
    const spawned: Array<{ model: string; dir?: string }> = [];

    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async (model, profile) => {
        if (profile?.name === "account-2" && /opus/i.test(model)) {
          return { state: "exhausted", checkedAt: now, resetAt: now + 86_400_000, scope: "model", modelFamily: "opus" };
        }
        return { state: "available", checkedAt: now };
      },
      which: () => "/usr/local/bin/claude",
      spawn: (_cmd, args, options) => {
        const modelIdx = args.indexOf("--model");
        spawned.push({ model: modelIdx >= 0 ? args[modelIdx + 1]! : "", dir: options?.env?.CLAUDE_CONFIG_DIR });
        return fakeChild([
          { type: "assistant", message: { id: "msg_m", content: [{ type: "text", text: "ok" }] } },
          { type: "result", subtype: "success", is_error: false, result: "ok" },
        ]);
      },
    });

    // Turn 1: Opus skips account-2 and succeeds on account-3
    const opusEvents: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed({ modelId: "claude-opus-5-6" }), makeIncoming(), e => opusEvents.push(e));
    expect(opusEvents.some(e => e.type === "done")).toBe(true);
    expect(spawned[0]).toEqual({ model: "claude-opus-5-6", dir: dir3 });

    // account-2 is cooled for Opus, NOT for Sonnet!
    expect(isClaudeProfileCooledDown("account-2", now, profileStatePath, "claude-opus-5-6")).toBe(true);
    expect(isClaudeProfileCooledDown("account-2", now, profileStatePath, "claude-sonnet-5")).toBe(false);
  });

  test("stateless round-robin pins tool-result turn to the profile that emitted tool_call_start", async () => {
    const dir2 = join(workDir, "rr2");
    const dir3 = join(workDir, "rr3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];
    const spawnedDirs: Array<string | undefined> = [];

    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "round-robin",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: (_cmd, _args, options) => {
        spawnedDirs.push(options?.env?.CLAUDE_CONFIG_DIR);
        if (spawnedDirs.length === 1) {
          return fakeChild([
            { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
            {
              type: "stream_event",
              event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tc_rr_1", name: "mcp__opencodex__ping" } },
            },
            {
              type: "stream_event",
              event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"msg\":\"hi\"}" } },
            },
            { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
            { type: "stream_event", event: { type: "message_stop" } },
          ]);
        }
        return fakeChild([
          { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
          { type: "assistant", message: { id: "msg_final", content: [{ type: "text", text: "pong" }] } },
          { type: "result", subtype: "success", is_error: false, result: "pong" },
        ]);
      },
    });

    // Turn 1: emits tool_call_start on account-2 (no selectedProfile, no session owner)
    const turn1Events: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed({
        context: {
          messages: [{ role: "user", content: "Ping", timestamp: 1 }],
          tools: [{ name: "ping", description: "Ping", parameters: { type: "object", properties: { msg: { type: "string" } } } }],
        },
      }),
      makeIncoming(),
      e => turn1Events.push(e),
    );
    expect(turn1Events.some(e => e.type === "tool_call_start" && e.id === "tc_rr_1")).toBe(true);

    // Turn 2: returns toolResult under round-robin -> MUST stay pinned to account-2!
    const turn2Events: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed({
        context: {
          messages: [
            { role: "user", content: "Ping", timestamp: 1 },
            { role: "assistant", content: [{ type: "toolCall", id: "tc_rr_1", name: "ping", arguments: {} }], timestamp: 2 },
            { role: "toolResult", toolCallId: "tc_rr_1", toolName: "ping", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
          ],
          tools: [{ name: "ping", description: "Ping", parameters: { type: "object", properties: { msg: { type: "string" } } } }],
        },
      }),
      makeIncoming(),
      e => turn2Events.push(e),
    );
    expect(turn2Events.some(e => e.type === "done")).toBe(true);
    expect(spawnedDirs).toEqual([dir2, dir2]);
  });

  test("persistent session pin prefers newer stateless checkpoint over older kept session", () => {
    const controller = new AbortController();
    const owner = { key: "owner-newer", signal: controller.signal };
    const msg: OcxMessage = { role: "user", content: "Hi", timestamp: 1 };
    const fpOld = { modelId: "claude-sonnet-5", effort: "", thinkingKey: "", systemKey: "", toolsKey: "", envKey: "e2", profileName: "account-2" };
    const fpNew = { ...fpOld, envKey: "e3", profileName: "account-3" };
    const oldSessionHistory = { fingerprint: fpOld, expectedHashes: [hashCanonicalClaudeMessage(msg)] };

    keepClaudeSession(owner, {
      sessionId: "sess-old",
      fingerprint: fpOld,
      expectedHashes: oldSessionHistory.expectedHashes,
      workspace: { dir: join(workDir, "ws-old"), promptFile: "p", remove: async () => {} },
    });
    const observed = getClaudeSessionProfileName(owner);
    expect(observed).toBe("account-2");

    // Simulate a newer stateless turn succeeding on account-3
    keepClaudeFallbackHistory(
      owner,
      { fingerprint: fpNew, expectedHashes: [hashCanonicalClaudeMessage(msg)] },
      {},
      { observedSession: getClaudeSessionHistory(owner) },
    );
    expect(getClaudeSessionHistory(owner)?.fingerprint.profileName).toBe("account-2");
    expect(getClaudeSessionProfileName(owner)).toBe("account-3");
  });

  test("failover across 3 profiles uses auth-recovery within guarded sendBudget and surfaces provider 429 on budget exhaustion", async () => {
    const dir2 = join(workDir, "b2");
    const dir3 = join(workDir, "b3");
    const dir4 = join(workDir, "b4");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    mkdirSync(dir4, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3), makeProfile("account-4", dir4)];

    const spawned: Array<string | undefined> = [];
    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: (_cmd, _args, options) => {
        const d = options?.env?.CLAUDE_CONFIG_DIR;
        spawned.push(d);
        if (d === dir2 || d === dir3) {
          return fakeChild([
            { type: "result", subtype: "error", is_error: true, result: "You've hit your 5-hour limit · resets 3pm (UTC)" },
          ]);
        }
        return fakeChild([
          { type: "assistant", message: { id: "msg_4", content: [{ type: "text", text: "Served by account-4" }] } },
          { type: "result", subtype: "success", is_error: false, result: "Served by account-4" },
        ]);
      },
    });

    // With CODEX_TEXT_GUARDED_BUDGET_POLICY (baseSendAllowance: 3), reaches healthy 3rd account!
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed(),
      { ...makeIncoming(), sendBudget: createRequestExecutionBudget(CODEX_TEXT_GUARDED_BUDGET_POLICY) },
      e => events.push(e),
    );
    expect(spawned).toEqual([dir2, dir3, dir4]);
    expect(events.some(e => e.type === "done")).toBe(true);

    // When budget denies any second send (maxTotalModelSends: 1), real provider 429 is returned (never SendBudgetExhaustedError)!
    resetClaudeAccountPoolStateForTests();
    clearClaudeProfileUsageMemoryForTests();
    const tightStatePath = join(workDir, "tight-profile-quotas.json");
    const tightAdapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath: tightStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: () => fakeChild([
        { type: "result", subtype: "error", is_error: true, result: "You've hit your 5-hour limit · resets 3pm (UTC)" },
      ]),
    });
    const tightEvents: AdapterEvent[] = [];
    await tightAdapter.runTurn!(
      makeParsed(),
      {
        ...makeIncoming(),
        sendBudget: createRequestExecutionBudget({
          maxTotalModelSends: 1,
          baseSendAllowance: 1,
          finalRecoveryAllowance: 0,
          maxAlternateTargetSends: 0,
          maxTargetTransitions: 0,
        }),
      },
      e => tightEvents.push(e),
    );
    const err = tightEvents.find(e => e.type === "error") as Extract<AdapterEvent, { type: "error" }> | undefined;
    expect(err?.status).toBe(429);
    expect(err?.code).toBe("rate_limit_exceeded");
  });

  test("stateless rate_limit_event is recorded and least-used ranks measured accounts ahead of unknown", async () => {
    const dir2 = join(workDir, "rl2");
    const dir3 = join(workDir, "rl3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];

    // Stateless turn emits rate_limit_event(status=allowed, utilization=0.05) on account-2
    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "pinned",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: () => fakeChild([
        {
          type: "rate_limit_event",
          rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.05 },
        },
        { type: "assistant", message: { id: "msg_rl", content: [{ type: "text", text: "ok" }] } },
        { type: "result", subtype: "success", is_error: false, result: "ok" },
      ]),
    });

    const events: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed(), makeIncoming(), e => events.push(e));
    expect(events.some(e => e.type === "done")).toBe(true);
    expect(peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath })?.quota?.fiveHourPercent).toBe(5);

    // account-3 has NO measured quota -> least-used MUST prefer measured 5% account-2 over unmeasured account-3!
    const least = selectClaudeCliCandidateProfiles({
      configDir,
      profileStatePath,
      profiles,
      strategy: "least-used",
      selectedProfile: "account-3",
      modelId: "claude-sonnet-5",
    });
    expect(least.candidates.map(p => p.name)).toEqual(["account-2", "account-3"]);
  });

  test("live Opus seven_day_opus rejection fails over for Opus without cooling Sonnet on Account A", async () => {
    const dir2 = join(workDir, "r21-2");
    const dir3 = join(workDir, "r21-3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];
    const now = Date.now();
    const resetEpochSec = Math.floor((now + 100 * 3_600_000) / 1000);
    const spawned: Array<{ model: string; dir?: string }> = [];

    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: now }),
      which: () => "/usr/local/bin/claude",
      spawn: (_cmd, args, options) => {
        const model = args[args.indexOf("--model") + 1]!;
        const dir = options?.env?.CLAUDE_CONFIG_DIR;
        spawned.push({ model, dir });
        if (dir === dir2 && model === "claude-opus-5-6") {
          return fakeChild([
            {
              type: "rate_limit_event",
              rate_limit_info: { status: "rejected", rateLimitType: "seven_day_opus", resetsAt: resetEpochSec },
            },
            { type: "result", subtype: "error", is_error: true, result: "You've hit your Opus limit · resets Oct 15 (UTC)" },
          ]);
        }
        return fakeChild([
          { type: "assistant", message: { id: "msg_ok", content: [{ type: "text", text: "ok" }] } },
          { type: "result", subtype: "success", is_error: false, result: "ok" },
        ]);
      },
    });

    const opusEvents: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed({ modelId: "claude-opus-5-6" }), makeIncoming(), e => opusEvents.push(e));
    expect(opusEvents.some(e => e.type === "done")).toBe(true);
    expect(spawned).toEqual([
      { model: "claude-opus-5-6", dir: dir2 },
      { model: "claude-opus-5-6", dir: dir3 },
    ]);

    // Account 2 is cooled ONLY for Opus, NEVER for Sonnet!
    expect(isClaudeProfileCooledDown("account-2", now, profileStatePath, "claude-opus-5-6")).toBe(true);
    expect(isClaudeProfileCooledDown("account-2", now, profileStatePath, "claude-sonnet-5")).toBe(false);
  });

  test("tool_result followed by trailing user text stays pinned under round-robin", async () => {
    const dir2 = join(workDir, "r23-2");
    const dir3 = join(workDir, "r23-3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];
    const spawnedDirs: Array<string | undefined> = [];

    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "round-robin",
      usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
      which: () => "/usr/local/bin/claude",
      spawn: (_cmd, _args, options) => {
        spawnedDirs.push(options?.env?.CLAUDE_CONFIG_DIR);
        if (spawnedDirs.length === 1) {
          return fakeChild([
            { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
            {
              type: "stream_event",
              event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tc_trail_1", name: "mcp__opencodex__ping" } },
            },
            {
              type: "stream_event",
              event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"msg\":\"hi\"}" } },
            },
            { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
            { type: "stream_event", event: { type: "message_stop" } },
          ]);
        }
        return fakeChild([
          { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
          { type: "assistant", message: { id: "msg_final", content: [{ type: "text", text: "done" }] } },
          { type: "result", subtype: "success", is_error: false, result: "done" },
        ]);
      },
    });

    const toolDef = [{ name: "ping", description: "Ping", parameters: { type: "object", properties: { msg: { type: "string" } } } }];
    await adapter.runTurn!(
      makeParsed({ context: { messages: [{ role: "user", content: "Ping", timestamp: 1 }], tools: toolDef } }),
      makeIncoming(),
      () => {},
    );

    // Messages request carrying tool_result followed by trailing user text block
    const turn2Events: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed({
        context: {
          messages: [
            { role: "user", content: "Ping", timestamp: 1 },
            { role: "assistant", content: [{ type: "toolCall", id: "tc_trail_1", name: "ping", arguments: { msg: "hi" } }], timestamp: 2 },
            { role: "toolResult", toolCallId: "tc_trail_1", toolName: "ping", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
            { role: "user", content: "Please summarize that result.", timestamp: 4 },
          ],
          tools: toolDef,
        },
      }),
      makeIncoming(),
      e => turn2Events.push(e),
    );
    expect(turn2Events.some(e => e.type === "done")).toBe(true);
    expect(spawnedDirs).toEqual([dir2, dir2]);
  });

  test("allowed rate_limit_event with overageStatus=rejected followed by upstream 500 stays 502 and does NOT cool or fail over", async () => {
    const dir2 = join(workDir, "r25-2");
    const dir3 = join(workDir, "r25-3");
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    mkdirSync(dir3, { recursive: true, mode: 0o700 });
    const profiles = [makeProfile("account-2", dir2), makeProfile("account-3", dir3)];
    const now = Date.now();
    let spawns = 0;

    const adapter = createClaudeCliAdapter(makeProvider(), {
      configDir,
      profileStatePath,
      profiles,
      strategy: "sticky-cache",
      selectedProfile: "account-2",
      usageAdmission: async () => ({ state: "available", checkedAt: now }),
      which: () => "/usr/local/bin/claude",
      spawn: () => {
        spawns++;
        return fakeChild([
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed",
              rateLimitType: "five_hour",
              utilization: 0.15,
              resetsAt: Math.floor((now + 5 * 3_600_000) / 1000),
              overageStatus: "rejected",
            },
          },
          { type: "result", subtype: "error", is_error: true, result: "Internal server error (HTTP 500)" },
        ]);
      },
    });

    const events: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed(), makeIncoming(), e => events.push(e));
    expect(spawns).toBe(1);
    const err = events.find(e => e.type === "error") as Extract<AdapterEvent, { type: "error" }> | undefined;
    expect(err?.status).not.toBe(429);
    expect(isClaudeProfileCooledDown("account-2", now, profileStatePath)).toBe(false);
  });
});

describe("Management API routes: /api/claude-cli/accounts*", () => {
  function makeCtx(method: string, path: string, body?: unknown, opts?: { local?: boolean; principal?: "gui-session" | "admin-token" | "none" }): ManagementContext {
    const url = new URL(`http://127.0.0.1:8317${path}`);
    const req = new Request(url.toString(), {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return {
      req,
      url,
      config: { port: 8317, host: "127.0.0.1", providers: {} } as unknown as OcxConfig,
      deps: {},
      version: "0.0.0-test",
      principal: opts?.principal === "none" ? undefined : (opts?.principal ?? "admin-token"),
      trustedLoopbackIngress: opts?.local ?? true,
      guiSessionIssuance: null,
      convergeCodexCatalog: async () => ({ status: "ok", reason: "none", phase: "commit", retryable: false, partialWrite: false } as never),
      syncClaudeAgentDefsBestEffort: async () => {},
    };
  }

  test("enforces local_only auth boundary", async () => {
    const res = await handleClaudeCliAccounts(
      makeCtx("GET", "/api/claude-cli/accounts", undefined, { local: false }),
      { storeOptions: { configDir, defaultClaudeHome }, profileStatePath },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "local_only" });
  });

  test.each([
    [undefined, "owner@example.com", "o***r@example.com"],
    [undefined, '"alice bob"@example.com', '"***"@example.com'],
    [undefined, '"alice@home"@example.com', '"***"@example.com'],
    [undefined, "alice bob@example.com", "a***b@example.com"],
    [false, "owner@example.com", "owner@example.com"],
  ])("with privacy.maskEmails=%p every answer shows the login %s as %s", async (maskEmails, email, shown) => {
    const deps = {
      storeOptions: { configDir, defaultClaudeHome },
      profileStatePath,
      probeDeps: {
        binary: "/usr/local/bin/claude",
        execStatus: async () => ({ exitCode: 0, stderr: "", stdout: JSON.stringify({ loggedIn: true, email, orgName: `${email}'s Organization`, subscriptionType: "pro" }) }),
        probeUsageEndpoint: async () => ({ fiveHourPercent: 1, weeklyPercent: 2, updatedAt: Date.now() }),
        detectDefaultToken: async () => ({ access: "def-tok", refresh: "def-ref" }),
      },
    };
    const send = async (method: string, path: string, body?: unknown) => {
      const ctx = makeCtx(method, path, body);
      if (maskEmails !== undefined) ctx.config.privacy = { maskEmails };
      const response = await handleClaudeCliAccounts(ctx, deps);
      expect(response.status).toBeLessThan(300);
      return await response.json() as { accounts: Array<Record<string, unknown>>; created?: Record<string, unknown>; probed?: Array<Record<string, unknown>> };
    };
    const base = "/api/claude-cli/accounts";
    const added = await send("POST", base, { action: "add", label: "work owner@example.com" });
    const label = maskEmails === false ? "work owner@example.com" : "work o***r@example.com";
    expect(added.created!.label).toBe(label);
    const probed = await send("POST", base + "/refresh-quota", { name: "default" });
    expect(probed.probed![0]!.identity).toMatchObject({ email: shown, organizationName: `${shown}'s Organization` });
    const answers = [added, probed, await send("GET", base), await send("POST", base, { action: "refresh-quota", name: "default" }),
      await send("PUT", base + "/settings", { strategy: "sticky-cache" }), await send("DELETE", base + "?name=account-2")];
    for (const answer of answers.slice(1)) {
      expect(answer.accounts[0]!.identity).toMatchObject({ email: shown });
      expect(answer.accounts[0]!.displayLabel).toContain(shown);
    }
    if (maskEmails === undefined) for (const answer of answers) expect(JSON.stringify(answer)).not.toMatch(/owner@|alice|bob/);
  });

  test("full lifecycle: list, add-with-optional-label, select, refresh-quota, settings, delete", async () => {
    const deps = {
      storeOptions: { configDir, defaultClaudeHome },
      profileStatePath,
      probeDeps: {
        binary: "/usr/local/bin/claude",
        execStatus: async (_bin: string, _args: string[], env: Record<string, string>) => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            loggedIn: true,
            email: env.CLAUDE_CONFIG_DIR ? "second@example.com" : "primary@example.com",
            orgName: "Company",
            subscriptionType: "max_20x",
          }),
        }),
        probeUsageEndpoint: async () => ({ fiveHourPercent: 22, weeklyPercent: 48, updatedAt: Date.now() }),
        detectDefaultToken: async () => ({ access: "def-tok", refresh: "def-ref" }),
      },
    };

    // 1. GET initial list
    const initialRes = await handleClaudeCliAccounts(makeCtx("GET", "/api/claude-cli/accounts"), deps);
    expect(initialRes.status).toBe(200);
    const initial = await initialRes.json() as Record<string, unknown>;
    expect(initial.selected).toBe("default");
    expect(initial.strategy).toBe("sticky-cache");
    expect(initial.delegationMode).toBe("open");
    expect(initial.autoQuotaProbe).toBe(true);

    // 2. POST add with EMPTY label -> auto-assigns account-2
    const addRes = await handleClaudeCliAccounts(makeCtx("POST", "/api/claude-cli/accounts", { action: "add" }), deps);
    expect(addRes.status).toBe(201);
    const added = await addRes.json() as { created: ClaudeCliAccountProfile; loginCommand: string; accounts: unknown[] };
    expect(added.created.name).toBe("account-2");
    expect(added.loginCommand).toBe(claudeLoginCommand(added.created.configDir));
    expect(added.accounts).toHaveLength(2);

    // Seed isolated credentials for account-2 so refresh-quota probes it cleanly.
    writeFileSync(join(added.created.configDir!, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "a2-tok", refreshToken: "a2-ref", expiresAt: Date.now() + 3_600_000 },
    }), { mode: 0o600 });

    // 3. POST select account-2
    const selRes = await handleClaudeCliAccounts(makeCtx("POST", "/api/claude-cli/accounts", { action: "select", name: "account-2" }), deps);
    expect(selRes.status).toBe(200);
    expect((await selRes.json() as { selected: string }).selected).toBe("account-2");

    // 4. POST /api/claude-cli/accounts/refresh-quota extracts real email/org/tier displayLabel
    const refRes = await handleClaudeCliAccounts(makeCtx("POST", "/api/claude-cli/accounts/refresh-quota", {}), deps);
    expect(refRes.status).toBe(200);
    const refBody = await refRes.json() as { accounts: Array<{ name: string; displayLabel: string; quota?: { fiveHourPercent?: number } }> };
    const a2Row = refBody.accounts.find(a => a.name === "account-2")!;
    expect(a2Row.displayLabel).toBe("s***d@example.com (Company · Max 20x)");
    expect(a2Row.quota?.fiveHourPercent).toBe(22);

    // 5. PUT /api/claude-cli/accounts/settings updates strategy, delegationMode, autoQuotaProbe
    const setRes = await handleClaudeCliAccounts(makeCtx("PUT", "/api/claude-cli/accounts/settings", {
      strategy: "least-used",
      delegationMode: "local-interactive-only",
      autoQuotaProbe: false,
    }), deps);
    expect(setRes.status).toBe(200);
    const setBody = await setRes.json() as Record<string, unknown>;
    expect(setBody.strategy).toBe("least-used");
    expect(setBody.delegationMode).toBe("local-interactive-only");
    expect(setBody.delegationEffectiveOpen).toBe(false);
    expect(setBody.autoQuotaProbe).toBe(false);

    // Invalid strategy returns 400
    const badRes = await handleClaudeCliAccounts(makeCtx("PUT", "/api/claude-cli/accounts/settings", { strategy: "invalid" }), deps);
    expect(badRes.status).toBe(400);

    // 6. DELETE /api/claude-cli/accounts removes account-2 and resets selection to default
    const delRes = await handleClaudeCliAccounts(makeCtx("DELETE", "/api/claude-cli/accounts?name=account-2"), deps);
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json() as { selected: string; accounts: Array<{ name: string }> };
    expect(delBody.selected).toBe("default");
    expect(delBody.accounts.map(a => a.name)).toEqual(["default"]);
    expect(listClaudeCliProfiles(deps.storeOptions).map(p => p.name)).toEqual(["default"]);

    // Refuses deleting default
    const delDefault = await handleClaudeCliAccounts(makeCtx("DELETE", "/api/claude-cli/accounts?name=default"), deps);
    expect(delDefault.status).toBe(400);
  });

  test("live wiring: handleManagementAPI dispatches /api/claude-cli/accounts lazily", async () => {
    const url = new URL("http://127.0.0.1:8317/api/claude-cli/accounts");
    const req = new Request(url.toString(), { method: "GET", headers: { host: "127.0.0.1:8317" } });
    const config = { port: 8317, hostname: "127.0.0.1", providers: {} } as unknown as OcxConfig;
    const response = await handleManagementAPI(req, url, config, {}, "admin-token", undefined, { trustedLoopback: true });
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const data = await response!.json() as { accounts: Array<{ name: string }>; strategy: string };
    expect(data.accounts.some(a => a.name === "default")).toBe(true);
    expect(data.strategy).toBe("sticky-cache");
  });
});
