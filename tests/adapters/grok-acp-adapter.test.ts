import { afterEach, describe, expect, test } from "bun:test";
import { isProxyError } from "../../src/lib/client-error-body";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import type { IncomingMeta } from "../../src/adapters/base";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import { createAcpSessionPool, type AcpChildProcess, type AcpSpawnFn } from "../../src/adapters/acp-core";
import {
  CURSOR_ACP_MIGRATION_METADATA, GROK_ACP_ACCOUNT_TYPE, GROK_ACP_BIN_ENV, GROK_ACP_PROVIDER_ID,
  GROK_FOUR_WAY_PROVIDERS, classifyGrokAcpError, classifyGrokUsageFailure, clearGrokVersionCacheForTests,
  createGrokAcpAdapter, grokAcpNetworkEnv, grokAcpProbeEnv, grokInitializeRefusal, grokProfileStore,
  launchForGrokProfile, parseGrokUsageOutput, parseGrokVersion, prepareGrokProfileDir,
  probeGrokAcpQuota, probeGrokVersion, resolveGrokBinary, signedInGrokProfile,
} from "../../src/adapters/grok-acp";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearGrokVersionCacheForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface FakeChildHandle {
  child: AcpChildProcess;
  stdinLines: string[];
  emitStdout(frame: unknown): void;
  emitStderr(text: string): void;
  close(code?: number | null): void;
}

function createFakeAcpChild(onFrame?: (frame: Record<string, unknown>, handle: FakeChildHandle) => void): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinLines: string[] = [];
  let inBuf = "";

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 77700 + Math.floor(Math.random() * 1000),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        emitter.emit("exit", 0, null);
        emitter.emit("close", 0, null);
      }
      return true;
    },
  }) as unknown as AcpChildProcess;

  const handle: FakeChildHandle = {
    child,
    stdinLines,
    emitStdout(frame: unknown) {
      stdout.write(`${JSON.stringify(frame)}\n`);
    },
    emitStderr(text: string) {
      stderr.write(text);
    },
    close(code = 0) {
      (child as { exitCode: number | null }).exitCode = code;
      emitter.emit("exit", code, null);
      emitter.emit("close", code, null);
    },
  };

  stdin.on("data", (chunk: Buffer) => {
    inBuf += chunk.toString("utf8");
    let nl = inBuf.indexOf("\n");
    while (nl >= 0) {
      const line = inBuf.slice(0, nl).trim();
      inBuf = inBuf.slice(nl + 1);
      if (line) {
        stdinLines.push(line);
        try {
          onFrame?.(JSON.parse(line) as Record<string, unknown>, handle);
        } catch {
          /* ignore */
        }
      }
      nl = inBuf.indexOf("\n");
    }
  });

  return handle;
}

function makeProvider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    baseUrl: "https://grok.com/build",
    ...overrides,
  } as OcxProviderConfig;
}

function makeIncoming(overrides: Partial<IncomingMeta> = {}): IncomingMeta {
  return {
    headers: new Headers(),
    translatorBudget: createTranslatorBudget(),
    ...overrides,
  };
}

function makeParsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "grok-acp/grok-4.7",
    context: {
      systemPrompt: ["Follow instructions."],
      messages: [{ role: "user", content: "Say hello" }],
      tools: [],
    },
    options: {},
    ...overrides,
  } as OcxParsedRequest;
}

describe("Grok 4-way separation and cursor-acp migration metadata", () => {
  test("all four Grok/xAI providers have distinct ids, account types, and zero credential sharing", () => {
    const entries = Object.values(GROK_FOUR_WAY_PROVIDERS);
    expect(entries.map(e => e.id).sort()).toEqual(["cursor", "grok-acp", "grok-legacy-oauth", "xai"]);
    expect(new Set(entries.map(e => e.accountType)).size).toBe(4);
    for (const entry of entries) {
      expect(entry.sharesCredentialsWith).toEqual([]);
    }
    expect(GROK_ACP_PROVIDER_ID).toBe("grok-acp");
    expect(GROK_ACP_ACCOUNT_TYPE).toBe("grok-acp-profile");

    expect(CURSOR_ACP_MIGRATION_METADATA.retainedForCompatibility).toBe(true);
    expect(CURSOR_ACP_MIGRATION_METADATA.targetForUnifiedGrokBinary).toBe("grok-acp");
    expect(CURSOR_ACP_MIGRATION_METADATA.targetForCursorOAuth).toBe("cursor");
    expect(CURSOR_ACP_MIGRATION_METADATA.credentialReuseAllowed).toBe(false);
  });
});

describe("grok-acp binary discovery, version probe, and multi-profile isolation", () => {
  test("refuses relative OPENCODEX_GROK_ACP_BIN override without falling back to PATH", () => {
    const res = resolveGrokBinary(
      { [GROK_ACP_BIN_ENV]: "relative/grok" },
      () => "/usr/local/bin/grok",
    );
    expect(res).toBeUndefined();
    expect(resolveGrokBinary({ [GROK_ACP_BIN_ENV]: "/opt/bin/grok" }, () => null)).toBe("/opt/bin/grok");
  });

  test("parses grok version and refuses standalone cursor binary in version and initialize", async () => {
    expect(parseGrokVersion("grok 1.0.116 (d45bc0d81417) [stable]")).toBe("1.0.116");
    expect(grokInitializeRefusal({ agentInfo: { name: "cursor-agent", version: "1.2.3" } })).toBeDefined();
    expect(grokInitializeRefusal({ agentInfo: { name: "grok-build", version: "1.0.116" } })).toBeUndefined();

    const dir = makeTempDir("ocx-grok-bin-");
    const fakeBin = join(dir, "grok");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });

    const refused = await probeGrokVersion(fakeBin, async () => "cursor-agent v2026.12.01");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe("not_grok");

    clearGrokVersionCacheForTests();
    let calls = 0;
    const unreadable = await probeGrokVersion(fakeBin, async () => {
      calls++;
      return undefined;
    });
    expect(unreadable.ok).toBe(false);
    // Unreadable probes must not be cached.
    const ok = await probeGrokVersion(fakeBin, async () => {
      calls++;
      return "grok 1.0.116";
    });
    expect(ok).toEqual({ ok: true, version: "1.0.116" });
    expect(calls).toBe(2);
  });

  test("isolates named profiles under private GROK_HOME and strips XAI_API_KEY / CURSOR_API_KEY", async () => {
    const profileRoot = makeTempDir("ocx-grok-profiles-");
    const configDir = makeTempDir("ocx-grok-cfg-");
    chmodSync(profileRoot, 0o700);

    const alphaDir = await prepareGrokProfileDir("alpha", profileRoot);
    expect(signedInGrokProfile(alphaDir)).toBe(false);
    expect(() => launchForGrokProfile("alpha", { root: profileRoot, requireSignedIn: true })).toThrow("signed out");

    writeFileSync(join(alphaDir, "auth.json"), '{"token":"present"}', { mode: 0o600 });
    expect(signedInGrokProfile(alphaDir)).toBe(true);

    grokProfileStore.selectProfile("alpha", configDir, profileRoot);
    expect(grokProfileStore.selectedName(configDir)).toBe("alpha");

    const launch = launchForGrokProfile("alpha", { root: profileRoot });
    expect(launch.env.GROK_HOME).toBe(alphaDir);
    expect(launch.leaderSocket).toBe(join(alphaDir, "leader.sock"));

    const env = grokAcpProbeEnv(
      { tmp: "/tmp/ws/.tmp" },
      {
        hostEnv: { XAI_API_KEY: "xai-shell-key", CURSOR_API_KEY: "cur-shell-key" },
        profileDir: alphaDir,
        extraEnv: { GROK_HOME: "/tmp/hijack" },
      },
    );
    expect(env.XAI_API_KEY).toBeUndefined();
    expect(env.CURSOR_API_KEY).toBeUndefined();
    expect(env.GROK_HOME).toBe(alphaDir);

    const netEnv = grokAcpNetworkEnv({ tmp: "/tmp/ws/.tmp" }, { proxy: null }, { profileDir: alphaDir });
    expect(netEnv.GROK_HOME).toBe(alphaDir);
  });
});

describe("grok-acp error classification and quota probe", () => {
  test("classifies not_eligible before needs_login, ignores bare 401/429 in IDs, and strips HTTP 407 proxy auth even with -32000", () => {
    expect(classifyGrokAcpError({ message: "Eligibility check failed. Please sign in with an eligible account." })).toBe("not_eligible");
    expect(classifyGrokAcpError({ message: "HTTP 403 [WKE=privacy-mode:legacy]" })).toBe("not_eligible");
    expect(classifyGrokAcpError({ code: -32000, message: "Auth required" })).toBe("needs_login");
    expect(classifyGrokAcpError({ code: -32000, message: "HTTP 407 Proxy Authentication Required" })).toBe("protocol");
    expect(classifyGrokAcpError({ code: -32000, message: "generic", data: { status: 407 } })).toBe("protocol");
    expect(classifyGrokAcpError({ message: "generic", data: { status: 401 } })).toBe("needs_login");
    expect(classifyGrokAcpError({ message: "generic", data: { http_status: 429 } })).toBe("quota_exhausted");
    expect(classifyGrokAcpError({ message: "Not logged in. Run grok login." })).toBe("needs_login");
    expect(classifyGrokAcpError({ message: "Request failed with HTTP 429" })).toBe("quota_exhausted");
    expect(classifyGrokAcpError({ message: "Internal error trace_id=1740199429002" })).toBe("protocol");
    expect(classifyGrokUsageFailure("", "HTTP 407 Proxy Authentication Required")).toBe("error");
  });

  test("parses weekly credits (incl. proto3 0% default), monthly pool, unified groups, and rejects model turns", () => {
    const weekly = parseGrokUsageOutput(JSON.stringify({
      config: {
        creditUsagePercent: 35,
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2027-01-01T00:00:00Z" },
      },
    }));
    expect(weekly?.quota.weeklyPercent).toBe(35);
    expect(weekly?.groups[0]?.buckets[0]?.remainingFraction).toBeCloseTo(0.65);

    const protoZero = parseGrokUsageOutput(JSON.stringify({
      config: {
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2027-01-01T00:00:00Z" },
      },
    }));
    expect(protoZero?.quota.weeklyPercent).toBe(0);

    const monthly = parseGrokUsageOutput(JSON.stringify({
      config: { monthlyLimit: 2000, used: 500, billingPeriodEnd: "2027-01-01T00:00:00Z" },
    }));
    expect(monthly?.quota.monthlyPercent).toBe(25);
    expect(monthly?.quota.creditsUsd?.remaining).toBe(15);

    for (const [usedCents, expectedPct, expectedRem] of [[2900, 29, 71], [5800, 58, 42]] as const) {
      const scaled = parseGrokUsageOutput(JSON.stringify({
        config: { monthlyLimit: 10000, used: usedCents, billingPeriodEnd: "2027-01-01T00:00:00Z" },
      }));
      expect(scaled?.quota.monthlyPercent).toBe(expectedPct);
      expect(scaled?.quota.creditsUsd?.remaining).toBe(expectedRem);
    }

    expect(parseGrokUsageOutput(JSON.stringify({
      num_turns: 1,
      config: { creditUsagePercent: 10, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } },
    }))).toBeNull();
  });

  test("probeGrokAcpQuota reports ok, needs_login, not_eligible, and unavailable cleanly without leaking stderr", async () => {
    const dir = makeTempDir("ocx-grok-quota-");
    const fakeBin = join(dir, "grok");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });
    const cfgDir = makeTempDir("ocx-grok-quota-cfg-");

    const probe = (ok: boolean, stdout: string, stderr = "") => probeGrokAcpQuota({
      binary: fakeBin, configDir: cfgDir, profileName: "default",
      runCli: async (_bin, args) => {
        const version = args[0] === "--version";
        return {
          ok: version || ok, exitCode: version || ok ? 0 : 1,
          stdout: version ? "grok 1.0.116\n" : stdout, stderr: version ? "" : stderr,
          timedOut: false, aborted: false, overflowed: false, spawnFailed: false,
        };
      },
    });
    const okRes = await probe(true, JSON.stringify({
      config: { creditUsagePercent: 42, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2027-01-01T00:00:00Z" } },
    }));
    expect(okRes.status).toBe("ok");
    expect(okRes.quota?.weeklyPercent).toBe(42);
    const loginRes = await probe(false, "", "Not logged in for secret-account-123");
    expect(loginRes.status).toBe("needs_login");
    expect(loginRes.detail).not.toContain("secret-account-123");
    const notEligibleRes = await probe(false, "", "Eligibility check failed for tenant-xyz. Please sign in.");
    expect(notEligibleRes.status).toBe("not_eligible");
    expect(notEligibleRes.detail).not.toContain("tenant-xyz");
    for (const ok of [true, false]) {
      const modelTurnRes = await probe(ok, JSON.stringify({ num_turns: 1, text: "You are not logged in" }));
      expect(modelTurnRes.status).toBe("error");
    }
  });
});

async function checkToolEof(fakeBin: string, configDir: string) {
  for (const ending of ["newline", "failed", "abort", "truncated", "eof"]) {
    const abort = new AbortController();
    const pool = createAcpSessionPool();
    const events: AdapterEvent[] = [];
    let reaped = 0;
    const adapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin, probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      configDir, profileName: "default", sessionPool: pool, reap: async () => { reaped++; },
      spawn: () => createFakeAcpChild((frame, h) => {
        const sessionId = "s-eof";
        if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: {} });
        else if (frame.method === "session/new") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId } });
        else if (frame.method === "session/prompt") {
          const update = { sessionUpdate: "tool_call", toolCallId: "t", name: "mcp__opencodex__read_file", rawInput: { path: "a.ts" } };
          const frameFor = (update: unknown) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
          if (ending !== "eof") h.emitStdout(frameFor(update));
          if (ending === "failed" || ending === "eof") {
            const last = ending === "failed" ? { sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed" } : update;
            (h.child.stdout as PassThrough).write(JSON.stringify(frameFor(last)));
          }
          if (ending === "truncated") (h.child.stdout as PassThrough).write('{"jsonrpc":');
          if (ending === "abort") abort.abort();
          queueMicrotask(() => h.close());
        }
      }).child,
    });
    const parsed = makeParsed({ modelId: "auto", _acpResumeOwner: { key: "eof", signal: new AbortController().signal } });
    parsed.context.tools = [{ name: "read_file", description: "read", parameters: { type: "object" } }];
    await adapter.runTurn!(parsed, makeIncoming({ abortSignal: abort.signal }), event => events.push(event));
    expect(pool.size()).toBe(0);
    expect(reaped).toBe(1);
    if (ending === "abort") expect(events).toEqual([]);
    else if (ending === "failed" || ending === "truncated") expect(events).toMatchObject([{ type: "error", code: "grok_acp_protocol" }]);
    else expect(events).toMatchObject([
      { type: "tool_call_start", name: "read_file" }, { type: "tool_call_delta", arguments: '{"path":"a.ts"}' },
      { type: "tool_call_end" }, { type: "done", stopReason: "tool_use", endTurn: false },
    ]);
  }
}

describe("createGrokAcpAdapter end-to-end ACP turns", () => {
  const modelOption = [{
    id: "model", name: "Model", category: "model", type: "select", currentValue: "grok-4.7",
    options: [{ value: "grok-4.7", name: "Grok 4.7" }, { value: "grok-4.6", name: "Grok 4.6" }],
  }];
  test("runs full turn, parks live child, reuses on matching prefix, and passes profile GROK_HOME", async () => {
    const dir = makeTempDir("ocx-grok-adapter-");
    const fakeBin = join(dir, "grok");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });
    const profileRoot = makeTempDir("ocx-grok-profroot-");
    chmodSync(profileRoot, 0o700);
    const workDir = await prepareGrokProfileDir("work", profileRoot);
    writeFileSync(join(workDir, "auth.json"), '{"key":"tok"}', { mode: 0o600 });

    const pool = createAcpSessionPool();
    let spawnCount = 0;
    let lastSpawnEnv: Record<string, string> | undefined;
    let lastSpawnArgs: string[] | undefined;

    const switchOptions = (currentValue: string) => [{
      ...modelOption[0], currentValue, options: [...modelOption[0]!.options].reverse(),
    }];
    const spawn: AcpSpawnFn = (_bin, args, opts) => {
      spawnCount++;
      lastSpawnEnv = opts.env;
      lastSpawnArgs = args;
      const handle = createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") {
          h.emitStdout({
            jsonrpc: "2.0",
            id: frame.id,
            result: {
              agentInfo: { name: "grok-build", version: "1.0.116" },
              agentCapabilities: { sessionCapabilities: { resume: true, systemPrompt: {} } },
            },
          });
        } else if (frame.method === "session/new") {
          const configOptions = switchOptions("grok-4.6");
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "grok-sess-1", configOptions } });
        } else if (frame.method === "session/set_config_option") {
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { configOptions: switchOptions("grok-4.7") } });
        } else if (frame.method === "session/prompt") {
          for (const update of [{ sessionUpdate: "usage_update", used: 900 }, { sessionUpdate: "config_option_update",
            configOptions: [{ id: "model", type: "select", currentValue: "grok-4.7", options: [{ value: "grok-4.7", name: "Grok" }] }] }]) {
            h.emitStdout({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "grok-sess-1", update } });
          }
          h.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "grok-sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { text: "thinking..." } } },
          });
          h.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "grok-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "Hello from Grok!" } } },
          });
          h.emitStdout({
            jsonrpc: "2.0",
            id: frame.id,
            result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 4 } },
          });
        }
      });
      return handle.child;
    };

    const adapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      spawn,
      reap: async () => {},
      profileName: "work",
      profileRoot,
      sessionPool: pool,
      configDir: makeTempDir("ocx-grok-cfg-"),
    });

    const ac = new AbortController();
    const owner = { key: "thread-1", signal: ac.signal };

    const events1: AdapterEvent[] = [];
    await adapter.runTurn!(makeParsed({ _acpResumeOwner: owner }), makeIncoming(), ev => events1.push(ev));
    expect(spawnCount).toBe(1);
    expect(lastSpawnEnv?.GROK_HOME).toBe(workDir);
    expect(lastSpawnArgs).toContain("--leader-socket");
    expect(events1.some(e => e.type === "thinking_delta" && e.thinking === "thinking...")).toBe(true);
    expect(events1.some(e => e.type === "text_delta" && e.text === "Hello from Grok!")).toBe(true);
    expect(events1.some(e => e.type === "done")).toBe(true);
    expect(events1.filter(e => e.type === "heartbeat")).toHaveLength(2);
    expect(events1.at(-1)).toMatchObject({ usage: { inputTokens: 12, outputTokens: 4, contextTotalTokens: 900 } });
    expect(pool.liveCount()).toBe(1);

    // Second turn with matching history prefix reuses the parked live child (no second spawn).
    const events2: AdapterEvent[] = [];
    await adapter.runTurn!(
      makeParsed({
        _acpResumeOwner: owner,
        context: {
          systemPrompt: ["Follow instructions."],
          messages: [
            { role: "user", content: "Say hello" },
            { role: "assistant", content: [{ type: "text", text: "Hello from Grok!" }] },
            { role: "user", content: "Turn two" },
          ],
          tools: [],
        },
      }),
      makeIncoming(),
      ev => events2.push(ev),
    );
    expect(spawnCount).toBe(1);
    expect(events2.some(e => e.type === "done")).toBe(true);

    await pool.clear();
  });

  test("maps needs_login, not_eligible, and captures tool calls on permission request", async () => {
    const dir = makeTempDir("ocx-grok-err-");
    const fakeBin = join(dir, "grok");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });

    await checkToolEof(fakeBin, dir);
    const runWithRpcError = async (rpcError: { code: number; message: string }) => {
      const adapter = createGrokAcpAdapter(makeProvider(), {
        resolveBinary: () => fakeBin,
        probeVersion: async () => ({ ok: true, version: "1.0.116" }),
        reap: async () => {},
        profileName: "default",
        configDir: makeTempDir("ocx-grok-cfg-"),
        spawn: () => createFakeAcpChild((frame, h) => {
          if (frame.method === "initialize") {
            h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { agentInfo: { name: "grok" } } });
          } else if (frame.method === "session/new") {
            h.emitStdout({ jsonrpc: "2.0", id: frame.id, error: rpcError });
          }
        }).child,
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed(), makeIncoming(), ev => events.push(ev));
      return events;
    };

    const loginEvents = await runWithRpcError({ code: -32000, message: "Not logged in" });
    expect(loginEvents[0]).toMatchObject({ type: "error", status: 401, code: "grok_acp_needs_login" });

    const ineligibleEvents = await runWithRpcError({ code: -32000, message: "Eligibility check failed" });
    expect(ineligibleEvents[0]).toMatchObject({ type: "error", status: 403, code: "grok_acp_not_eligible" });

    // Capture-only client tool hook intercepts permission request and cancels permission.
    let sentLines: string[] = [];
    const captureAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: makeTempDir("ocx-grok-cfg-"),
      captureHooks: {
        captureToolCall: () => ({
          id: "tc-1",
          callId: "call_0123456789abcdef0123456789abcdef",
          wireName: "read_file",
          args: { path: "README.md" },
          events: [
            { type: "tool_call_start", id: "call_0123456789abcdef0123456789abcdef", name: "read_file" },
            { type: "tool_call_delta", arguments: '{"path":"README.md"}' },
            { type: "tool_call_end" },
          ],
        }),
      },
      spawn: () => {
        const handle = createFakeAcpChild((frame, h) => {
          if (frame.method === "initialize") {
            h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { agentInfo: { name: "grok" } } });
          } else if (frame.method === "session/new") {
            const configOptions = [{ ...modelOption[0], options: modelOption[0]!.options.slice(0, 1) }];
            h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-cap", configOptions } });
          } else if (frame.method === "session/prompt") {
            h.emitStdout({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { toolCallId: "tc-1" } });
            h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } });
          }
        });
        sentLines = handle.stdinLines;
        return handle.child;
      },
    });
    const capEvents: AdapterEvent[] = [];
    await captureAdapter.runTurn!(makeParsed(), makeIncoming(), ev => capEvents.push(ev));
    expect(capEvents.some(e => e.type === "tool_call_start" && e.name === "read_file")).toBe(true);
    expect(capEvents.some(e => e.type === "done" && e.stopReason === "tool_use")).toBe(true);
    expect(sentLines.some(l => l.includes('"outcome":"cancelled"') && l.includes('"id":99'))).toBe(true);
    const tools = ["read_file", "write_file"].map(name => ({ name, description: name, parameters: { type: "object" } }));
    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
    const note = Buffer.alloc(3_200_012, 42);
    note.write("tEXtNote\0", 4);
    note.writeUInt32BE(note.length - 12, 0);
    note.writeUInt32BE(Bun.hash.crc32(note.subarray(4, -4)) >>> 0, note.length - 4);
    const imageUrl = "data:image/png;base64," + Buffer.concat([pixel.subarray(0, -12), note, pixel.subarray(-12)]).toString("base64");
    const exercise = async (toolChoice: OcxParsedRequest["options"]["toolChoice"], capture: boolean, audio = true) => {
      const events: AdapterEvent[] = [];
      let catalog: string[] = [], sends = 0, pending: unknown;
      let frames: string[] = [];
      const adapter = createGrokAcpAdapter(makeProvider(), {
        resolveBinary: () => fakeBin, probeVersion: async () => ({ ok: true, version: "1.0.116" }),
        reap: async () => {}, profileName: "default", configDir: dir, turnTimeoutMs: 3_000,
        spawn: () => {
          const handle = createFakeAcpChild((frame, h) => {
            const sessionId = "capture";
            if (frame.method === "initialize") {
              h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { agentCapabilities: { promptCapabilities: { audio, image: true, embeddedContext: true } } } });
            } else if (frame.method === "session/new") {
              const [server] = (frame.params as { mcpServers: { args: string[] }[] }).mcpServers;
              if (server) catalog = JSON.parse(readFileSync(server.args.at(-1)!, "utf8")).map((t: { name: string }) => t.name);
              h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId } });
            } else if (frame.method === "session/prompt") {
              pending = frame.id;
              if (capture) {
                for (const [id, name] of ["write_file", "read_file"].entries()) {
                  const toolCall = { toolCallId: "t" + id, title: "opencodex: " + name, rawInput: { path: "a.ts" } };
                  h.emitStdout({ jsonrpc: "2.0", id: 91 + id, method: "session/request_permission", params: { sessionId, toolCall } });
                }
              }
              if (!capture || !catalog.length) h.emitStdout({ jsonrpc: "2.0", id: pending, result: { stopReason: "end_turn", usage: capture ? undefined : { inputTokens: 12, outputTokens: 4 } } });
            } else if (frame.method === "session/cancel") {
              h.emitStdout({ jsonrpc: "2.0", id: pending, result: { stopReason: "cancelled", usage: { inputTokens: 8 } } });
              h.emitStdout({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", status: "cancelled",
                toolCallId: "sib", name: "mcp__opencodex__read_file", rawInput: { path: "b.ts" } } } });
            }
          });
          frames = handle.stdinLines;
          return handle.child;
        },
      });
      const request = makeParsed({ modelId: "auto", options: { toolChoice }, context: { tools, messages: [
        { role: "user", timestamp: 0, content: [
          { type: "audio", data: "AQID", format: "wav", text: "sound" },
          { type: "document", text: "doc", data: "AQID", mediaType: "application/pdf" },
          ...(capture && toolChoice !== "none" ? [{ type: "image" as const, imageUrl }] : []),
        ] },
      ] } });
      await adapter.runTurn!(request, makeIncoming({ onPhysicalSend: () => { sends++; } }), e => events.push(e));
      return { events, catalog, sends, frames };
    };
    const captured = await exercise({ name: "read_file" }, true);
    expect(captured.catalog).toEqual(["read_file"]);
    expect(captured.sends).toBe(1);
    const prompt = JSON.parse(captured.frames.find(line => line.includes('"method":"session/prompt"'))!).params.prompt;
    expect(prompt.find((part: { type: string }) => part.type === "image").data.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(captured.frames.filter(line => line.includes('"outcome":"cancelled"'))).toHaveLength(2);
    expect(captured.frames.filter(line => line.includes('"method":"session/cancel"'))).toHaveLength(1);
    expect(prompt).toContainEqual({ type: "audio", data: "AQID", mimeType: "audio/wav" });
    expect(captured.events.filter(e => e.type === "tool_call_start").map(e => e.name)).toEqual(["read_file", "read_file"]);
    expect(captured.events.filter(e => e.type === "tool_call_delta").map(e => JSON.parse(e.arguments).path)).toEqual(["a.ts", "b.ts"]);
    expect(prompt.find((part: { type: string }) => part.type === "resource").resource).toMatchObject({ blob: "AQID", mimeType: "application/pdf" });
    expect(captured.events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", usage: { inputTokens: 8 } });
    const unknown = await exercise({ name: "missing" }, true);
    expect(unknown.sends).toBe(0);
    expect(unknown.events.at(-1)).toMatchObject({ type: "error", status: 400, code: "grok_acp_tool_catalog" });
    const missing = await exercise("required", false);
    expect(missing.events.at(-1)).toMatchObject({ type: "error", code: "required_tool_contract_unsatisfied", usage: { inputTokens: 12, outputTokens: 4 } });
    expect(isProxyError(missing.events.at(-1)!)).toBe(true);
    const none = await exercise("none", true);
    expect(none.catalog).toEqual([]);
    expect(none.events).toEqual([{ type: "done" }]);
    const denied = await exercise("auto", false, false);
    expect(denied.sends).toBe(0);
    expect(denied.events.at(-1)).toMatchObject({ status: 400, code: "unsupported_input_modality" });
  });

  test("regression: resume fallback sends full history, UTF-8 split chunks decode cleanly, session/load suppresses replay, refusal emits incomplete, model proof fails closed, and sendBudget refusal propagates", async () => {
    const dir = makeTempDir("ocx-grok-reg-");
    const fakeBin = join(dir, "grok");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });
    const cfgDir = makeTempDir("ocx-grok-reg-cfg-");

    // 1. Model proof fails closed when session omits model selector for an explicit model.
    const unprovenAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      spawn: () => createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: {} });
        else if (frame.method === "session/new") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-no-model" } });
      }).child,
    });
    const unprovenEvents: AdapterEvent[] = [];
    await unprovenAdapter.runTurn!(makeParsed(), makeIncoming(), ev => unprovenEvents.push(ev));
    expect(unprovenEvents[0]).toMatchObject({ type: "error", code: "grok_acp_model_unproven" });

    // 2. Multi-byte UTF-8 split across chunks + refusal emits incomplete(content_filter).
    const utf8Adapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      spawn: () => createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: {} });
        else if (frame.method === "session/new") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-utf8", configOptions: modelOption } });
        else if (frame.method === "session/prompt") {
          const line = Buffer.from(
            `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-utf8", update: { sessionUpdate: "agent_message_chunk", content: { text: "한글" } } } })}\n`,
            "utf8",
          );
          const splitAt = line.indexOf(Buffer.from("한", "utf8")) + 1;
          (h.child.stdout as PassThrough).write(line.subarray(0, splitAt));
          (h.child.stdout as PassThrough).write(line.subarray(splitAt));
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "refusal" } });
        }
      }).child,
    });
    const utf8Events: AdapterEvent[] = [];
    await utf8Adapter.runTurn!(makeParsed(), makeIncoming(), ev => utf8Events.push(ev));
    expect(utf8Events.some(e => e.type === "text_delta" && e.text === "한글")).toBe(true);
    expect(utf8Events.some(e => e.type === "incomplete" && e.reason === "content_filter")).toBe(true);

    // 3. Resume fallback to session/new clears resume state and delivers full conversation history.
    const pool = createAcpSessionPool();
    const ac = new AbortController();
    const owner = { key: "resume-fallback", signal: ac.signal };
    const ws = { dir: makeTempDir("ocx-grok-rfws-"), tmp: makeTempDir("ocx-grok-rftmp-"), remove: async () => {} };
    const firstMsgs = [
      { role: "user" as const, content: "FIRST_MSG" },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "FIRST_ANS" }], timestamp: 1 },
    ];
    const reqTurn2 = makeParsed({
      _acpResumeOwner: owner,
      context: {
        systemPrompt: ["Follow instructions."],
        messages: [...firstMsgs, { role: "user", content: "SECOND_MSG" }],
        tools: [],
      },
    });
    const { canonicalSystemPromptHash, canonicalToolsDigest } = await import("../../src/adapters/acp-core");
    const { readGrokExecutable } = await import("../../src/adapters/grok-acp");
    const exe = readGrokExecutable(fakeBin)!;
    pool.keep({
      owner,
      sessionId: "old-sess",
      workspace: ws,
      model: "grok-4.7",
      systemKey: canonicalSystemPromptHash(reqTurn2),
      toolsKey: canonicalToolsDigest(reqTurn2),
      profileKey: JSON.stringify(["default", null, ""]),
      executableIdentity: exe.identity,
      prefixMessages: firstMsgs,
      supportsResume: true,
      supportsLoad: true,
    });

    let sentPromptText = "";
    const fallbackAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      sessionPool: pool,
      spawn: () => createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") {
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { agentCapabilities: { sessionCapabilities: { resume: true } } } });
        } else if (frame.method === "session/resume") {
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, error: { code: -32001, message: "session expired" } });
        } else if (frame.method === "session/new") {
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "fresh-sess", configOptions: modelOption } });
        } else if (frame.method === "session/prompt") {
          sentPromptText = JSON.stringify(frame.params);
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      }).child,
    });
    const fbEvents: AdapterEvent[] = [];
    await fallbackAdapter.runTurn!(reqTurn2, makeIncoming(), ev => fbEvents.push(ev));
    expect(fbEvents.some(e => e.type === "done")).toBe(true);
    expect(sentPromptText).toContain("FIRST_MSG");
    expect(sentPromptText).toContain("SECOND_MSG");
    expect(sentPromptText).toContain("Follow instructions.");

    // 4. session/load suppresses replayed historical chunks prior to session/prompt.
    const loadPool = createAcpSessionPool();
    const loadOwner = { key: "load-replay", signal: ac.signal };
    loadPool.keep({
      owner: loadOwner,
      sessionId: "load-sess",
      workspace: { dir: makeTempDir("ocx-grok-ldws-"), tmp: makeTempDir("ocx-grok-ldtmp-"), remove: async () => {} },
      model: "grok-4.7",
      systemKey: canonicalSystemPromptHash(reqTurn2),
      toolsKey: canonicalToolsDigest(reqTurn2),
      profileKey: JSON.stringify(["default", null, ""]),
      executableIdentity: exe.identity,
      prefixMessages: firstMsgs,
      supportsResume: false,
      supportsLoad: true,
    });
    const loadAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      sessionPool: loadPool,
      spawn: () => createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") {
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { agentCapabilities: { loadSession: true } } });
        } else if (frame.method === "session/load") {
          h.emitStdout({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "load-sess", update: { sessionUpdate: "agent_message_chunk", content: { text: "OLD_REPLAY" } } } });
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "load-sess", configOptions: modelOption } });
        } else if (frame.method === "session/prompt") {
          h.emitStdout({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "load-sess", update: { sessionUpdate: "agent_message_chunk", content: { text: "NEW_REPLY" } } } });
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      }).child,
    });
    const loadEvents: AdapterEvent[] = [];
    await loadAdapter.runTurn!({ ...reqTurn2, _acpResumeOwner: loadOwner }, makeIncoming(), ev => loadEvents.push(ev));
    expect(loadEvents.some(e => e.type === "text_delta" && e.text === "OLD_REPLAY")).toBe(false);
    expect(loadEvents.some(e => e.type === "text_delta" && e.text === "NEW_REPLY")).toBe(true);

    // 5. sendBudget permit.use() === false aborts send, releases permit, and rejects with SendBudgetExhaustedError.
    let permitReleased = false;
    let promptWritten = false;
    const budgetAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      spawn: () => createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: {} });
        else if (frame.method === "session/new") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-budget", configOptions: modelOption } });
        else if (frame.method === "session/prompt") promptWritten = true;
      }).child,
    });
    const fakeBudget = {
      reserveDispatch: () => ({
        allowed: true,
        permit: {
          use: () => false,
          release: () => { permitReleased = true; },
        },
      }),
    } as unknown as IncomingMeta["sendBudget"];
    await expect(
      budgetAdapter.runTurn!(makeParsed(), makeIncoming({ sendBudget: fakeBudget }), () => {}),
    ).rejects.toBeInstanceOf(SendBudgetExhaustedError);
    expect(promptWritten).toBe(false);
    expect(permitReleased).toBe(true);

    // 6. Synchronous spawn failure cleans up workspace and emits grok_acp_unavailable.
    let syncWsRemoved = false;
    const syncThrowAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      createWorkspace: async () => ({ dir: "/tmp/sync-ws", tmp: "/tmp/sync-ws/.tmp", remove: async () => { syncWsRemoved = true; } }),
      profileName: "default",
      configDir: cfgDir,
      spawn: () => { throw new Error("spawn EACCES"); },
    });
    const syncEvents: AdapterEvent[] = [];
    await syncThrowAdapter.runTurn!(makeParsed(), makeIncoming(), ev => syncEvents.push(ev));
    expect(syncWsRemoved).toBe(true);
    expect(syncEvents[0]).toMatchObject({ type: "error", code: "grok_acp_unavailable" });

    await pool.clear();
    await loadPool.clear();
  });

  test("regression R2: failed reap retains old workspace, resume without configOptions falls back to session/new, abort during workspace setup does not spawn, model switch mid-turn fails, and stdin listeners do not leak", async () => {
    const dir = makeTempDir("ocx-grok-r2-");
    const fakeBin = join(dir, "grok");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });
    const cfgDir = makeTempDir("ocx-grok-r2-cfg-");
    const { canonicalSystemPromptHash, canonicalToolsDigest, AcpTreeCleanupError } = await import("../../src/adapters/acp-core");
    const { readGrokExecutable } = await import("../../src/adapters/grok-acp");
    const exe = readGrokExecutable(fakeBin)!;
    const ac = new AbortController();
    const firstMsgs = [
      { role: "user" as const, content: "FIRST_R2" },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ANS_R2" }], timestamp: 1 },
    ];
    const req2 = makeParsed({
      context: {
        systemPrompt: ["Follow instructions."],
        messages: [...firstMsgs, { role: "user", content: "SECOND_R2" }],
        tools: [],
      },
    });

    // 1. Failed reap drops resume candidate, retains old workspace, and starts fresh in a new workspace.
    let oldWsRemoved = false;
    const oldWsDir = makeTempDir("ocx-grok-oldws-");
    const oldWs = { dir: oldWsDir, tmp: makeTempDir("ocx-grok-oldtmp-"), remove: async () => { oldWsRemoved = true; } };
    const r2Pool = createAcpSessionPool({ liveTtlMs: 5 });
    const reapOwner = { key: "reap-fail-owner", signal: ac.signal };
    const fakeLive = createFakeAcpChild();
    r2Pool.keep({
      owner: reapOwner,
      sessionId: "sess-reap",
      workspace: oldWs,
      model: "grok-4.7",
      systemKey: canonicalSystemPromptHash(req2),
      toolsKey: canonicalToolsDigest(req2),
      profileKey: JSON.stringify(["default", null, ""]),
      executableIdentity: exe.identity,
      prefixMessages: firstMsgs,
      supportsResume: true,
      supportsLoad: false,
      live: {
        child: fakeLive.child,
        nextId: 5,
        configOptions: undefined,
        modes: undefined,
        allowsImage: true,
        supportsResume: true,
        supportsLoad: false,
        toolsKey: canonicalToolsDigest(req2),
        executableIdentity: exe.identity,
        profileKey: JSON.stringify(["default", null, ""]),
        seenToolCalls: new Set(),
        claim: () => "",
        release: async () => { throw new AcpTreeCleanupError("Grok Build (ACP)"); },
      },
    });
    // Wait for liveTtlMs idle eviction so reaping rejects.
    await new Promise(resolve => setTimeout(resolve, 25));

    let spawnedCwd = "";
    let sentPrompt = "";
    const reapAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      sessionPool: r2Pool,
      spawn: (_bin, _args, opts) => {
        spawnedCwd = opts.cwd;
        return createFakeAcpChild((frame, h) => {
          if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { agentCapabilities: { sessionCapabilities: { resume: true } } } });
          else if (frame.method === "session/new") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "fresh-after-reap", configOptions: modelOption } });
          else if (frame.method === "session/prompt") {
            sentPrompt = JSON.stringify(frame.params);
            h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
          }
        }).child;
      },
    });
    const reapEvents: AdapterEvent[] = [];
    await reapAdapter.runTurn!({ ...req2, _acpResumeOwner: reapOwner }, makeIncoming(), ev => reapEvents.push(ev));
    expect(reapEvents.some(e => e.type === "done")).toBe(true);
    expect(oldWsRemoved).toBe(false);
    expect(spawnedCwd).not.toBe(oldWsDir);
    expect(sentPrompt).toContain("FIRST_R2");

    // 2. session/resume succeeding without configOptions falls back to session/new with full history.
    const noOptsPool = createAcpSessionPool();
    const noOptsOwner = { key: "resume-no-opts", signal: ac.signal };
    noOptsPool.keep({
      owner: noOptsOwner,
      sessionId: "sess-no-opts",
      workspace: { dir: makeTempDir("ocx-grok-nooptws-"), tmp: makeTempDir("ocx-grok-noopttmp-"), remove: async () => {} },
      model: "grok-4.7",
      systemKey: canonicalSystemPromptHash(req2),
      toolsKey: canonicalToolsDigest(req2),
      profileKey: JSON.stringify(["default", null, ""]),
      executableIdentity: exe.identity,
      prefixMessages: firstMsgs,
      supportsResume: true,
      supportsLoad: false,
    });
    let sawSessionNewAfterResume = false;
    let promptAfterFallback = "";
    const noOptsAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      sessionPool: noOptsPool,
      spawn: () => createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { agentCapabilities: { sessionCapabilities: { resume: true } } } });
        else if (frame.method === "session/resume") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "sess-no-opts" } });
        else if (frame.method === "session/new") {
          sawSessionNewAfterResume = true;
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "fresh-with-opts", configOptions: modelOption } });
        } else if (frame.method === "session/prompt") {
          promptAfterFallback = JSON.stringify(frame.params);
          h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      }).child,
    });
    const noOptsEvents: AdapterEvent[] = [];
    await noOptsAdapter.runTurn!({ ...req2, _acpResumeOwner: noOptsOwner }, makeIncoming(), ev => noOptsEvents.push(ev));
    expect(sawSessionNewAfterResume).toBe(true);
    expect(noOptsEvents.some(e => e.type === "done")).toBe(true);
    expect(promptAfterFallback).toContain("FIRST_R2");

    // 3. Abort during workspace setup cleans up workspace and never spawns.
    const abortCtrl = new AbortController();
    let abortWsRemoved = false;
    let spawnedOnAbort = false;
    const abortAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      createWorkspace: async () => {
        abortCtrl.abort();
        return { dir: "/tmp/aborted-ws", tmp: "/tmp/aborted-ws/.tmp", remove: async () => { abortWsRemoved = true; } };
      },
      profileName: "default",
      configDir: cfgDir,
      spawn: () => {
        spawnedOnAbort = true;
        throw new Error("should not spawn");
      },
    });
    await abortAdapter.runTurn!(makeParsed(), makeIncoming({ abortSignal: abortCtrl.signal }), () => {});
    expect(abortWsRemoved).toBe(true);
    expect(spawnedOnAbort).toBe(false);

    // 4. Mid-turn config_option_update switching model emits grok_acp_model_switched.
    const switchAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      spawn: () => createFakeAcpChild((frame, h) => {
        if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: {} });
        else if (frame.method === "session/new") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-sw", configOptions: modelOption } });
        else if (frame.method === "session/prompt") {
          h.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s-sw",
              update: {
                sessionUpdate: "config_option_update",
                configOptions: [{ ...modelOption[0], currentValue: "grok-4.6" }],
              },
            },
          });
        }
      }).child,
    });
    const swEvents: AdapterEvent[] = [];
    await switchAdapter.runTurn!(makeParsed(), makeIncoming(), ev => swEvents.push(ev));
    expect(swEvents[0]).toMatchObject({ type: "error", code: "grok_acp_model_switched" });

    // 5. Repeated live reuse does not leak stdin error listeners AND detects trailing config_option_update in same chunk as prompt reply.
    const reusePool = createAcpSessionPool();
    const reuseOwner = { key: "reuse-listeners", signal: ac.signal };
    let reusedChild: AcpChildProcess | undefined;
    let setConfigCalls = 0;
    const reuseAdapter = createGrokAcpAdapter(makeProvider(), {
      resolveBinary: () => fakeBin,
      probeVersion: async () => ({ ok: true, version: "1.0.116" }),
      reap: async () => {},
      profileName: "default",
      configDir: cfgDir,
      sessionPool: reusePool,
      spawn: () => {
        const handle = createFakeAcpChild((frame, h) => {
          if (frame.method === "initialize") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: {} });
          else if (frame.method === "session/new") h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-reuse", configOptions: modelOption } });
          else if (frame.method === "session/set_config_option") {
            setConfigCalls++;
            h.emitStdout({ jsonrpc: "2.0", id: frame.id, result: { configOptions: modelOption } });
          } else if (frame.method === "session/prompt") {
            // Emit prompt reply AND a trailing model switch in the SAME stdout chunk.
            const combined = [
              JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-reuse", update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } } }),
              JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } }),
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-reuse",
                  update: { sessionUpdate: "config_option_update", configOptions: [{ ...modelOption[0], currentValue: "grok-4.6" }] },
                },
              }),
            ].join("\n") + "\n";
            (h.child.stdout as PassThrough).write(combined);
          }
        });
        reusedChild = handle.child;
        return handle.child;
      },
    });
    const history: Array<{ role: "user"; content: string } | { role: "assistant"; content: Array<{ type: "text"; text: string }>; timestamp: number }> = [];
    for (let turn = 0; turn < 5; turn++) {
      history.push({ role: "user", content: `turn-${turn}` });
      await reuseAdapter.runTurn!(
        makeParsed({
          _acpResumeOwner: reuseOwner,
          context: { systemPrompt: ["Follow instructions."], messages: [...history], tools: [] },
        }),
        makeIncoming(),
        () => {},
      );
      history.push({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: turn + 1 });
    }
    expect(reusedChild?.stdin?.listenerCount("error")).toBe(1);
    expect(setConfigCalls).toBe(4);

    await r2Pool.clear();
    await noOptsPool.clear();
    await reusePool.clear();
  });
});
