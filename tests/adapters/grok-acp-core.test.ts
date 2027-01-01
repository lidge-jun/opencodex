import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  resetOptionalShutdownHooksForTests,
  runOptionalShutdownHooks,
} from "../../src/lib/optional-shutdown-hooks";
import type { AdapterEvent, OcxParsedRequest } from "../../src/types";
import {
  AcpProfileError,
  AcpTreeCleanupError,
  InvalidProviderEgressError,
  NdjsonLineDecoder,
  UnsupportedAcpMediaError,
  acpSessionUpdateToEvents,
  applyAcpNetworkEgress,
  buildAcpPromptBlocks,
  buildInitializeFrame,
  buildMethodNotFoundFrame,
  buildPermissionCancelledFrame,
  buildSessionCancelFrame,
  buildSessionNewFrame,
  buildSessionPromptFrame,
  buildScopedAcpEnv,
  canonicalHistoryPrefixHash,
  canonicalSystemPromptHash,
  canonicalToolsDigest,
  classifyAcpFrame,
  classifyAcpStopReason,
  createAcpProcessRegistry,
  createAcpProfileStore,
  createAcpSessionPool,
  createAcpToolBatcher,
  createAcpVersionProbeCache,
  createPrivateTurnWorkspace,
  createRawLinePump,
  currentAcpSelection,
  ensurePrivateProfileDir,
  findAcpConfigSelector,
  mapAcpUsage,
  mapAcpUsageUpdate,
  matchAcpSelectValue,
  mintAcpToolCallId,
  parkLiveAcpChild,
  parseAcpAgentCapabilities,
  parseAcpConfigOptions,
  parseNumericVersionToken,
  patchAcpConfigOptionValue,
  patchRawAcpConfigOptionValue,
  readAcpExecutable,
  reapAcpProcessTree,
  reduceCodeModeCatalog,
  runBoundedCliCommand,
  trackAcpChild,
  validAcpProfileName,
  waitForCancelSettlement,
  type AcpChildProcess,
  type AcpLiveChildHandle,
  type AcpParkedTurn,
} from "../../src/adapters/acp-core";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function baseParsedRequest(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "grok-4.7",
    context: {
      systemPrompt: ["Be concise."],
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
    },
    options: {},
    ...overrides,
  } as OcxParsedRequest;
}

describe("acp-core framing and NDJSON decoder", () => {
  test("builds standard ACP v1 frames and classifies shapes strictly", () => {
    const init = buildInitializeFrame(1, "2.100.0");
    expect(classifyAcpFrame(init)).toMatchObject({ kind: "request", id: 1, method: "initialize" });

    const newSess = buildSessionNewFrame(2, "/tmp/ws", { systemPrompt: "sys", mcpServers: [] });
    expect(classifyAcpFrame(newSess)).toMatchObject({ kind: "request", id: 2, method: "session/new" });

    const cancel = buildSessionCancelFrame("sess-1");
    expect(classifyAcpFrame(cancel)).toEqual({
      kind: "notification",
      method: "session/cancel",
      params: { sessionId: "sess-1" },
    });

    const perm = buildPermissionCancelledFrame(7);
    expect(classifyAcpFrame(perm)).toEqual({
      kind: "response",
      id: 7,
      result: { outcome: { outcome: "cancelled" } },
    });

    const notFound = buildMethodNotFoundFrame("req-9");
    expect(classifyAcpFrame(notFound)).toEqual({
      kind: "response",
      id: "req-9",
      error: { code: -32601, message: "Method not found" },
    });

    expect(classifyAcpFrame({ jsonrpc: "1.0", id: 1, result: {} })).toEqual({ kind: "invalid" });
    expect(classifyAcpFrame({ jsonrpc: "2.0", id: 1, result: {}, error: { code: -1 } })).toEqual({ kind: "invalid" });
    expect(classifyAcpFrame({ jsonrpc: "2.0", id: 1 })).toEqual({ kind: "invalid" });
    expect(classifyAcpFrame(buildSessionPromptFrame(3, "s1", "hi"))).toMatchObject({ kind: "request", id: 3 });
  });

  test("NdjsonLineDecoder handles BOM, leading banner tolerance, split chunks, tail handoff, and byte caps", () => {
    const decoder = new NdjsonLineDecoder({ maxLineBytes: 256, maxTotalBytes: 1024, allowLeadingBanners: true });
    const b1 = decoder.push("\uFEFFStarting Grok ACP...\n");
    expect(b1.frames).toEqual([]);
    expect(b1.invalidLines).toBe(0);
    expect(decoder.hasSeenFrame()).toBe(false);

    const b2 = decoder.push('{"jsonrpc":"2.0","id":1,"res');
    expect(b2.frames).toEqual([]);
    expect(decoder.tail()).toBe('{"jsonrpc":"2.0","id":1,"res');

    const b3 = decoder.push('ult":{"sessionId":"s1"}}\nnot-json-after-frame\n');
    expect(b3.frames).toEqual([{ kind: "response", id: 1, result: { sessionId: "s1" } }]);
    expect(b3.invalidLines).toBe(1);
    expect(decoder.hasSeenFrame()).toBe(true);

    const lineOverflow = new NdjsonLineDecoder({ maxLineBytes: 32, maxTotalBytes: 1024 });
    expect(lineOverflow.push("x".repeat(40)).overflow).toBe("line");

    const totalOverflow = new NdjsonLineDecoder({ maxLineBytes: 256, maxTotalBytes: 40 });
    expect(totalOverflow.push("a".repeat(25) + "\n").overflow).toBeUndefined();
    expect(totalOverflow.push("b".repeat(25) + "\n").overflow).toBe("total");

    // Multi-byte UTF-8 character split mid-sequence across two Buffer chunks must decode losslessly.
    const utf8Decoder = new NdjsonLineDecoder();
    const rawLine = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "한글" } })}\n`, "utf8");
    const splitAt = rawLine.indexOf(Buffer.from("한", "utf8")) + 1;
    const part1 = utf8Decoder.push(rawLine.subarray(0, splitAt));
    const part2 = utf8Decoder.push(rawLine.subarray(splitAt));
    expect(part1.frames).toEqual([]);
    expect(part2.frames).toEqual([{ kind: "notification", method: "session/update", params: { text: "한글" } }]);
  });

  test("parses config options, matches selectors, maps usage, updates, and stop reasons", () => {
    const options = parseAcpConfigOptions([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "grok-4.7",
        options: [
          { value: "grok-4.7", name: "Grok 4.7" },
          { value: "grok-4.6", name: "Grok 4.6" },
        ],
      },
    ]);
    expect(options).toBeDefined();
    const sel = findAcpConfigSelector(options!, "model");
    expect(sel.ok).toBe(true);
    if (sel.ok) {
      expect(currentAcpSelection(sel.selector)?.value).toBe("grok-4.7");
      expect(matchAcpSelectValue(sel.selector.values, ["Grok 4.6"])).toEqual({
        ok: true,
        value: { value: "grok-4.6", name: "Grok 4.6" },
      });
    }

    const usage = mapAcpUsage({ inputTokens: 100, cachedReadTokens: 40, cachedWriteTokens: 10, outputTokens: 25, thoughtTokens: 12 });
    expect(usage).toEqual({
      inputTokens: 150,
      outputTokens: 25,
      cachedInputTokens: 40,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 10,
      reasoningOutputTokens: 12,
    });

    const updated = mapAcpUsageUpdate({ sessionUpdate: "usage_update", used: 500 }, usage);
    expect(updated?.contextTotalTokens).toBe(500);

    expect(acpSessionUpdateToEvents({ sessionUpdate: "agent_message_chunk", content: { text: "hi" } })).toEqual([
      { type: "text_delta", text: "hi" },
    ]);
    expect(acpSessionUpdateToEvents({ sessionUpdate: "agent_thought_chunk", content: { text: "hmm" } })).toEqual([
      { type: "thinking_delta", thinking: "hmm" },
    ]);

    expect(classifyAcpStopReason("end_turn", false)).toEqual({ kind: "done" });
    expect(classifyAcpStopReason("max_tokens", false)).toEqual({ kind: "done", stopReason: "max_tokens" });
    expect(classifyAcpStopReason("max_turn_requests", false)).toEqual({ kind: "turn_limit" });
    expect(classifyAcpStopReason("cancelled", true)).toEqual({ kind: "aborted" });
    expect(classifyAcpStopReason("cancelled", false)).toEqual({ kind: "cancelled" });
  });

  test("buildAcpPromptBlocks fences messages and validates inline images", () => {
    const req = baseParsedRequest({
      context: {
        systemPrompt: ["Sys line"],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Look at this" },
              { type: "image", imageUrl: "data:image/png;base64,AAAA" },
            ],
          },
        ],
        tools: [],
      },
    });
    const blocks = buildAcpPromptBlocks(req, { includeSystem: true, allowImages: true });
    expect(blocks.some(b => b.type === "image" && b.mimeType === "image/png" && b.data === "AAAA")).toBe(true);
    expect(() => buildAcpPromptBlocks(req, { includeSystem: true, allowImages: false })).toThrow(UnsupportedAcpMediaError);
  });
});

describe("acp-core process lifecycle and workspace isolation", () => {
  test("createPrivateTurnWorkspace isolates outside home and rejects tempRoot inside home", async () => {
    const home = makeTempDir("ocx-acp-home-");
    const inside = join(home, "subtmp");
    mkdirSync(inside, { recursive: true });
    await expect(
      createPrivateTurnWorkspace({ home, prefix: "ocx-test-", label: "Test ACP", tempRoot: inside }),
    ).rejects.toThrow("inside the OpenCodex home");

    const ws = await createPrivateTurnWorkspace({ home, prefix: "ocx-test-", label: "Test ACP" });
    expect(ws.dir.startsWith(home)).toBe(false);
    expect(ws.tmp).toBe(join(ws.dir, ".tmp"));
    await ws.remove();
  });

  test("reapAcpProcessTree confirms POSIX PGID reap and rejects unconfirmed Windows/POSIX cleanup", async () => {
    const child = new EventEmitter() as unknown as AcpChildProcess & { exitCode: number | null; signalCode: NodeJS.Signals | null; pid?: number };
    child.pid = 424242;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;

    const signals: Array<[number, NodeJS.Signals | 0]> = [];
    let groupAlive = true;
    const reapPromise = reapAcpProcessTree(child, {
      label: "Test ACP",
      graceMs: 20,
      reapTimeoutMs: 500,
      platform: "darwin",
      warnTreeFailure: () => {},
      signalGroup: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGTERM") {
          setTimeout(() => {
            child.exitCode = 0;
            child.emit("exit", 0, null);
          }, 5);
        } else if (sig === "SIGKILL") {
          groupAlive = false;
        } else if (sig === 0 && !groupAlive) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
      },
    });
    await reapPromise;
    expect(signals.some(([, s]) => s === "SIGTERM")).toBe(true);
    expect(signals.some(([, s]) => s === "SIGKILL")).toBe(true);

    const winChild = new EventEmitter() as unknown as AcpChildProcess & { exitCode: number | null; signalCode: NodeJS.Signals | null; pid?: number };
    winChild.pid = 5151;
    winChild.exitCode = null;
    winChild.signalCode = null;
    winChild.kill = () => true;
    await expect(
      reapAcpProcessTree(winChild, {
        label: "Test ACP",
        graceMs: 10,
        reapTimeoutMs: 200,
        platform: "win32",
        warnTreeFailure: () => {},
        killWindowsTree: (_pid, done) => done(false),
      }),
    ).rejects.toThrow(AcpTreeCleanupError);
  });

  test("process registry releases tracked child on leader exit", () => {
    const killed: number[] = [];
    const registry = createAcpProcessRegistry(pid => killed.push(pid));
    const child = new EventEmitter() as EventEmitter & { pid: number };
    child.pid = 9001;
    trackAcpChild(child, registry);
    expect(registry.size()).toBe(1);
    child.emit("exit");
    expect(registry.size()).toBe(0);
    registry.killAll();
    expect(killed).toEqual([]);
  });

  test("runBoundedCliCommand handles pre-aborted signal without spawning", async () => {
    const ac = new AbortController();
    ac.abort();
    let spawned = false;
    const res = await runBoundedCliCommand("/nonexistent/binary", ["--version"], {
      label: "Test ACP",
      cwd: tmpdir(),
      env: {},
      timeoutMs: 1000,
      signal: ac.signal,
      spawn: () => {
        spawned = true;
        throw new Error("should not spawn");
      },
    });
    expect(spawned).toBe(false);
    expect(res.aborted).toBe(true);
    expect(res.ok).toBe(false);
  });
});

describe("acp-core multi-profile isolation and scoped env", () => {
  test("validates profile names, refuses symlinks, and persists selection atomically", async () => {
    expect(validAcpProfileName("work-1")).toBe(true);
    expect(validAcpProfileName("default")).toBe(false);
    expect(validAcpProfileName("../escape")).toBe(false);

    const root = makeTempDir("ocx-profiles-root-");
    const configDir = makeTempDir("ocx-profiles-cfg-");
    chmodSync(root, 0o700);

    const workDir = await ensurePrivateProfileDir(root, "work");
    const authFile = join(workDir, "auth.json");
    writeFileSync(authFile, '{"ok":true}', { mode: 0o600 });

    const external = makeTempDir("ocx-symlink-target-");
    symlinkSync(external, join(root, "link-prof"));
    await expect(ensurePrivateProfileDir(root, "link-prof")).rejects.toThrow(AcpProfileError);

    const store = createAcpProfileStore({
      providerId: "test-acp",
      label: "Test ACP",
      selectedFileName: "test-acp-selected",
      defaultRoot: () => root,
      isSignedInProfile: dir => {
        try {
          return Boolean(require("node:fs").statSync(join(dir, "auth.json")).size > 0);
        } catch {
          return false;
        }
      },
    });

    expect(store.selectedName(configDir)).toBe("default");
    expect(store.listSignedInProfiles(root)).toEqual(["work"]);
    store.selectProfile("work", configDir, root);
    expect(store.selectedName(configDir)).toBe("work");
    expect(store.catalogSelection(configDir, root)?.name).toBe("work");

    store.removeProfile("work", configDir, root);
    expect(store.selectedName(configDir)).toBe("default");
    expect(store.listProfiles(root)).toEqual([]);
  });

  test("buildScopedAcpEnv scrubs cross-provider keys, pins profile env last, and validates proxy egress", () => {
    const env = buildScopedAcpEnv({
      workspace: { tmp: "/tmp/ws/.tmp" },
      hostEnv: {
        OPENAI_API_KEY: "sk-openai-secret",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        CURSOR_API_KEY: "cur-secret",
        XAI_API_KEY: "xai-secret",
      },
      extraEnv: {
        GROK_HOME: "/tmp/attacker",
        SAFE_FLAG: "1",
      },
      pinnedEnv: {
        GROK_HOME: "/tmp/isolated-profile",
      },
    });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CURSOR_API_KEY).toBeUndefined();
    expect(env.XAI_API_KEY).toBeUndefined();
    expect(env.GROK_HOME).toBe("/tmp/isolated-profile");
    expect(env.SAFE_FLAG).toBe("1");
    expect(env.NO_COLOR).toBe("1");

    const proxied = applyAcpNetworkEgress(env, {
      providerName: "grok-acp",
      targetUrl: "https://cli-chat-proxy.grok.com",
      provider: { proxy: "http://127.0.0.1:8888", noProxy: "internal.test" },
      hostEnv: {},
    });
    expect(proxied.HTTPS_PROXY).toBe("http://127.0.0.1:8888/");
    expect(proxied.NO_PROXY).toContain("internal.test");
    expect(proxied.NO_PROXY).toContain("127.0.0.1");

    expect(() =>
      applyAcpNetworkEgress(env, {
        providerName: "grok-acp",
        targetUrl: "https://cli-chat-proxy.grok.com",
        provider: { proxy: "not-a-valid-proxy-url" },
        hostEnv: {},
      }),
    ).toThrow(InvalidProviderEgressError);
  });
});

describe("acp-core parked/live session pool and prefix guard", () => {
  test("reuses live session on matching prefix and retires on whitespace or profile drift", async () => {
    const retiredReasons: string[] = [];
    const pool = createAcpSessionPool({
      onRetire: (_entry, reason) => retiredReasons.push(reason),
      maxLiveSessions: 2,
      maxKeptSessions: 4,
    });

    const ac = new AbortController();
    const owner = { key: "conv-1", signal: ac.signal };
    const ws = { dir: "/tmp/fake-ws", tmp: "/tmp/fake-ws/.tmp", remove: async () => {} };
    let released = false;
    const fakeChild = new EventEmitter() as unknown as AcpChildProcess & { exitCode: null; signalCode: null };
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;

    const live: AcpLiveChildHandle = {
      child: fakeChild,
      nextId: 5,
      configOptions: [],
      modes: undefined,
      allowsImage: true,
      supportsResume: true,
      supportsLoad: false,
      toolsKey: "tools-1",
      executableIdentity: "exe-1",
      profileKey: "profile:work",
      seenToolCalls: new Set(),
      claim: () => '{"partial":true}',
      release: async () => { released = true; },
    };

    const req1 = baseParsedRequest({
      context: {
        systemPrompt: ["Sys"],
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "text", text: "hello" }] },
        ],
        tools: [],
      },
    });
    const sysKey = canonicalSystemPromptHash(req1);
    const toolsKey = canonicalToolsDigest(req1);

    pool.keep({
      owner,
      sessionId: "sess-abc",
      workspace: ws,
      model: "grok-4.7",
      systemKey: sysKey,
      toolsKey,
      profileKey: "profile:work",
      executableIdentity: "exe-1",
      prefixMessages: req1.context.messages,
      supportsResume: true,
      supportsLoad: false,
      live,
    });
    expect(pool.size()).toBe(1);
    expect(pool.liveCount()).toBe(1);

    const req2 = baseParsedRequest({
      context: {
        systemPrompt: ["Sys"],
        messages: [
          ...req1.context.messages,
          { role: "user", content: "follow-up" },
        ],
        tools: [],
      },
    });
    const candidate = pool.take({
      owner,
      parsed: req2,
      model: "grok-4.7",
      systemKey: sysKey,
      toolsKey,
      profileKey: "profile:work",
      executableIdentity: "exe-1",
    });
    expect(candidate?.sessionId).toBe("sess-abc");
    expect(candidate?.liveTail).toBe('{"partial":true}');
    expect(candidate?.delta.context.messages).toEqual([{ role: "user", content: "follow-up" }]);

    // Whitespace drift in earlier history must retire the session instead of reusing.
    expect(
      canonicalHistoryPrefixHash([{ role: "user", content: "hi" }]),
    ).not.toBe(
      canonicalHistoryPrefixHash([{ role: "user", content: "hi " }]),
    );

    pool.keep({
      owner,
      sessionId: "sess-abc",
      workspace: ws,
      model: "grok-4.7",
      systemKey: sysKey,
      toolsKey,
      profileKey: "profile:work",
      executableIdentity: "exe-1",
      prefixMessages: req1.context.messages,
      supportsResume: true,
      supportsLoad: false,
      live,
    });
    const drifted = pool.take({
      owner,
      parsed: baseParsedRequest({
        context: {
          systemPrompt: ["Sys"],
          messages: [
            { role: "user", content: "hi " },
            { role: "assistant", content: [{ type: "text", text: "hello" }] },
            { role: "user", content: "follow-up" },
          ],
          tools: [],
        },
      }),
      model: "grok-4.7",
      systemKey: sysKey,
      toolsKey,
      profileKey: "profile:work",
      executableIdentity: "exe-1",
    });
    expect(drifted).toBeUndefined();
    expect(retiredReasons).toContain("prefix_hash_drift");
    expect(released).toBe(true);
    expect(mintAcpToolCallId()).toMatch(/^call_[0-9a-f]{32}$/);

    // Deeply nested tool args (> 64 levels) must never throw from keep() or strand workspaces.
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 70; i++) deep = { nested: deep };
    let deepRemoved = false;
    const keptDeep = pool.keep({
      owner,
      sessionId: "sess-deep",
      workspace: { dir: "/tmp/deep-ws", tmp: "/tmp/deep-ws/.tmp", remove: async () => { deepRemoved = true; } },
      model: "grok-4.7",
      systemKey: sysKey,
      toolsKey,
      profileKey: "profile:work",
      executableIdentity: "exe-1",
      prefixMessages: [
        { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "deep", arguments: deep }], timestamp: 1 },
      ],
      supportsResume: true,
      supportsLoad: false,
    });
    expect(keptDeep).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(deepRemoved).toBe(true);

    // Supervised live child drops immediately when onUnexpectedExit fires.
    let exitTrigger: (() => void) | undefined;
    let supervisedReleased = false;
    const supervisedLive: AcpLiveChildHandle = {
      ...live,
      onUnexpectedExit: cb => { exitTrigger = cb; },
      release: async () => { supervisedReleased = true; },
    };
    pool.keep({
      owner: { key: "conv-sup", signal: ac.signal },
      sessionId: "sess-sup",
      workspace: ws,
      model: "grok-4.7",
      systemKey: sysKey,
      toolsKey,
      profileKey: "profile:work",
      executableIdentity: "exe-1",
      prefixMessages: req1.context.messages,
      supportsResume: true,
      supportsLoad: false,
      live: supervisedLive,
    });
    expect(pool.liveCount()).toBe(1);
    exitTrigger?.();
    expect(pool.liveCount()).toBe(0);
    expect(supervisedReleased).toBe(true);

    await pool.clear();
  });

  test("session pool re-registers shutdown hook, propagates incomplete shutdown, and returns reaping on dead/unclaimable live child", async () => {
    const owner = { key: "conv-p1", signal: new AbortController().signal };
    const wsDir = makeTempDir("ocx-p1-ws-");
    const ws = { dir: wsDir, tmp: join(wsDir, ".tmp"), remove: async () => {} };
    const req1 = baseParsedRequest({ context: { systemPrompt: ["Sys"], messages: [{ role: "user", content: "hi", timestamp: 0 }, { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 0 }], tools: [] } });
    const req2 = baseParsedRequest({ context: { systemPrompt: ["Sys"], messages: [...req1.context.messages, { role: "user", content: "next", timestamp: 0 }], tools: [] } });
    const sysKey = canonicalSystemPromptHash(req1);
    const toolsKey = canonicalToolsDigest(req1);
    const makeLive = (exitCode: number | null, claim: () => string | undefined, release: () => Promise<void>): AcpLiveChildHandle => ({
      child: Object.assign(new EventEmitter(), { exitCode, signalCode: null }) as unknown as AcpChildProcess,
      nextId: 2, configOptions: [], modes: undefined, allowsImage: true, supportsResume: true, supportsLoad: false,
      toolsKey, executableIdentity: "exe-1", profileKey: "p1", seenToolCalls: new Set(), claim, release,
    });
    const keepSpec = { owner, workspace: ws, model: "grok-4.7", systemKey: sysKey, toolsKey, profileKey: "p1", executableIdentity: "exe-1", prefixMessages: req1.context.messages, supportsResume: true, supportsLoad: false };

    const pool = createAcpSessionPool({ shutdownKey: "test-acp-core-p1-reap" });
    for (const mode of ["dead", "unclaimable"] as const) {
      let released = false;
      pool.keep({ ...keepSpec, sessionId: `sess-${mode}`, live: makeLive(mode === "dead" ? 1 : null, () => (mode === "unclaimable" ? undefined : ""), async () => { released = true; }) });
      const taken = pool.take({ owner, parsed: req2, model: "grok-4.7", systemKey: sysKey, toolsKey, profileKey: "p1", executableIdentity: "exe-1" });
      expect(taken?.live).toBeUndefined();
      expect(taken?.reaping).toBeDefined();
      await taken?.reaping;
      expect(released).toBe(true);
    }

    // Same pool re-registers after hook reset, succeeds on clean release, and propagates keep() & in-flight park() failures.
    resetOptionalShutdownHooksForTests();
    let fallbackCalled = 0;
    const shutdownPool = createAcpSessionPool({ shutdownKey: "test-acp-core-p1-shutdown", onShutdownIncomplete: () => { fallbackCalled += 1; } });
    shutdownPool.keep({ ...keepSpec, sessionId: "sess-pre", live: makeLive(null, () => "", async () => {}) });
    expect(await runOptionalShutdownHooks({ deadlineMs: Date.now() + 1000 })).toBe(true);
    expect(fallbackCalled).toBe(0);

    resetOptionalShutdownHooksForTests();
    shutdownPool.keep({ ...keepSpec, sessionId: "sess-shut", live: makeLive(null, () => "", async () => { throw new Error("reap failed"); }) });
    expect(await runOptionalShutdownHooks({ deadlineMs: Date.now() + 1000 })).toBe(false);
    expect(fallbackCalled).toBe(1);

    resetOptionalShutdownHooksForTests();
    const parkAbort = new AbortController();
    let rejectInFlight!: (err: Error) => void;
    const inFlightRelease = new Promise<void>((_, reject) => { rejectInFlight = reject; });
    const fakeTurn = {
      account: "default", sessionId: "sess-park", promptId: 1, callIds: ["call_1"], state: () => "parked",
      settled: new Promise(() => {}), onLost: () => {}, deliver: () => false, settle: () => {}, claimIdle: () => false, dispose: () => {},
    } as unknown as AcpParkedTurn;
    shutdownPool.park({
      owner: { key: "conv-park", signal: parkAbort.signal }, turn: fakeTurn, workspace: ws, model: "grok-4.7",
      systemKey: sysKey, toolsKey, profileKey: "p1", executableIdentity: "exe-1",
      historyMessages: req1.context.messages, live: makeLive(null, () => "", () => inFlightRelease),
    });
    parkAbort.abort();
    const shutdownPromise = runOptionalShutdownHooks({ deadlineMs: Date.now() + 1000 });
    rejectInFlight(new Error("in-flight park reap failed"));
    expect(await shutdownPromise).toBe(false);
    expect(fallbackCalled).toBe(2);
    resetOptionalShutdownHooksForTests();
  });
});

describe("acp-core binary, config-options, and client-tools", () => {
  test("binary probe cache runs beforeCache before hits, skips caching unreadable verdicts, and invalidates on file change", async () => {
    const binPath = join(makeTempDir("ocx-acp-bin-"), "fake-cli");
    writeFileSync(binPath, "#!/bin/sh\necho 1.2.3\n", { mode: 0o755 });
    expect(readAcpExecutable(binPath)?.path).toBeTruthy();
    expect(parseNumericVersionToken("cursor-agent v2026.12.01 (abc)")).toBe("2026.12.01");

    const cache = createAcpVersionProbeCache<{ ok: boolean; tag: string }>();
    let runs = 0;
    let block = false;
    const probeOnce = (output: string | undefined) => cache.probe({
      binary: binPath, run: async () => { runs += 1; return output; },
      onMissing: () => ({ ok: false, tag: "missing" }), onChanged: () => ({ ok: false, tag: "changed" }),
      onUnreadable: () => ({ ok: false, tag: "unreadable" }),
      beforeCache: () => (block ? { ok: false, tag: "blocked" } : undefined),
      evaluate: out => ({ verdict: { ok: true, tag: out }, cache: true }),
    });
    expect(await probeOnce(undefined)).toEqual({ ok: false, tag: "unreadable" });
    expect(await probeOnce("v1.0.0")).toEqual({ ok: true, tag: "v1.0.0" });
    expect(await probeOnce("v2.0.0")).toEqual({ ok: true, tag: "v1.0.0" });
    expect(runs).toBe(2);
    block = true;
    expect(await probeOnce("v3.0.0")).toEqual({ ok: false, tag: "blocked" });
    block = false;
    writeFileSync(binPath, "#!/bin/sh\necho 2.0.0-longer-body\n", { mode: 0o755 });
    expect(await probeOnce("v2.0.0")).toEqual({ ok: true, tag: "v2.0.0" });
    expect(runs).toBe(3);
  });

  test("patchAcpConfigOptionValue, patchRawAcpConfigOptionValue, and parseAcpAgentCapabilities preserve structure", () => {
    const raw = [{ id: "model", category: "model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }];
    const parsed = parseAcpConfigOptions(raw)!;
    expect(patchAcpConfigOptionValue(parsed, "model", "b")[0]?.currentValue).toBe("b");
    expect(parsed[0]?.currentValue).toBe("a");
    expect((patchRawAcpConfigOptionValue(raw, "model", "b") as Array<{ currentValue: string }>)[0]?.currentValue).toBe("b");
    expect(parseAcpAgentCapabilities({ loadSession: true, promptCapabilities: { image: false }, sessionCapabilities: { resume: {} } }))
      .toEqual({ allowsImage: false, supportsResume: true, supportsLoad: true });
  });

  test("reduceCodeModeCatalog reduces oversized code-mode catalogs to exec/wait and rejects non-code-mode overflows", () => {
    const filler = Array.from({ length: 130 }, (_, i) => ({ name: `tool_${i}`, description: `Helper ${i}`, parameters: { type: "object", properties: {} } }));
    const codeModeReq = baseParsedRequest({
      context: {
        systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }],
        tools: [{ name: "exec", freeform: true, description: "Run JS using ALL_TOOLS", parameters: { type: "object" } }, { name: "wait", description: "Wait", parameters: { type: "object" } }, ...filler],
      },
    });
    const reduced = reduceCodeModeCatalog(codeModeReq, { providerLabel: "Test ACP", createError: msg => new Error(msg) });
    expect(reduced.declared).toBe(132);
    expect(reduced.request.context.tools?.map(t => t.name)).toEqual(["exec", "wait"]);
    expect(() => reduceCodeModeCatalog(
      baseParsedRequest({ context: { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: filler } }),
      { providerLabel: "Test ACP", createError: msg => new Error(msg) },
    )).toThrow("can expose at most");
  });
});

describe("acp-core turn-io, live-child, and capture-turn", () => {
  test("createRawLinePump stops immediately on settle leaving unread tail intact and distinguishes leading JSON errors", () => {
    const frames: unknown[] = [];
    let malformed = 0;
    let settled = false;
    const pump = createRawLinePump({
      isSettled: () => settled, onFrame: parsed => { frames.push(parsed); settled = true; },
      onMalformedLine: () => { malformed += 1; }, onLineLimit: () => {}, onTotalLimit: () => {},
    });
    pump.push("starting banner\n");
    expect(malformed).toBe(0);
    pump.push("{broken-json\n");
    expect(malformed).toBe(1);
    pump.push('{"id":1}\n{"id":2}\npartial');
    expect(frames).toEqual([{ id: 1 }]);
    expect(pump.takeBuffer()).toBe('{"id":2}\npartial');
  });

  test("parkLiveAcpChild tracks idle JSON updates and marks child gone on callback rejection or buffer overflow", async () => {
    const makeFakeChild = (pid: number, stdout = new PassThrough(), stdin = new PassThrough()) =>
      Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, stdin, stdout, stderr: new PassThrough(), kill: () => true }) as unknown as AcpChildProcess;
    const stdout = new PassThrough();
    const seen: unknown[] = [];
    let gone = false;
    const parked = parkLiveAcpChild({
      child: makeFakeChild(9999, stdout), pendingTail: "", reap: async () => {},
      onIdleJsonLine: frame => (frame.reject === true ? false : void seen.push(frame)),
      onGone: () => { gone = true; },
    });
    stdout.write('{"method":"session/update","params":{"ok":true}}\n');
    await Promise.resolve();
    expect(seen).toEqual([{ method: "session/update", params: { ok: true } }]);
    stdout.write('{"reject":true}\n');
    await Promise.resolve();
    expect(gone).toBe(true);
    expect(parked.isGone()).toBe(true);
    expect(parked.claim()).toBeUndefined();
    await parked.release();

    const stdout2 = new PassThrough();
    const stdin2 = new PassThrough();
    const overflowed = parkLiveAcpChild({ child: makeFakeChild(9998, stdout2, stdin2), pendingTail: "x".repeat(64), maxBufferedBytes: 16, reap: async () => {} });
    expect(overflowed.isGone()).toBe(true);
    expect(stdout2.listenerCount("data")).toBe(0);
    expect(stdin2.listenerCount("error")).toBe(1);
    overflowed.detach();
  });

  test("createAcpToolBatcher coalesces siblings on microtask, rejects failed siblings, and preserves permission-cancelled calls", async () => {
    const settled: string[] = [];
    const batcher = createAcpToolBatcher<{ id: string; events: AdapterEvent[] }>({
      capture: raw => (typeof (raw as { toolCallId?: unknown }).toolCallId === "string" ? { id: (raw as { toolCallId: string }).toolCallId, events: [] } : undefined),
      canCapture: () => true, hasPromptReplied: () => false,
      onSettleToolUse: () => settled.push("tool_use"), onSettleDeferred: () => settled.push("deferred"),
    });
    expect(batcher.captureCall({ toolCallId: "t1" }, true)).toBe(true);
    expect(batcher.captureCall({ toolCallId: "t2" }, false)).toBe(true);
    expect(batcher.captureCall({ toolCallId: "t2", status: "failed" }, false)).toBe(true);
    expect(batcher.captureCall({ toolCallId: "t1", status: "cancelled" }, false)).toBe(true);
    await Promise.resolve();
    expect(settled).toEqual(["tool_use"]);
    expect(batcher.allCapturedTools().map(t => t.id)).toEqual(["t1"]);

    const ac = new AbortController();
    ac.abort();
    const stdout = new PassThrough();
    const cancelChild = Object.assign(new EventEmitter(), { pid: 9997, exitCode: null, signalCode: null, stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => true }) as unknown as AcpChildProcess;
    expect((await waitForCancelSettlement({ child: cancelChild, sessionId: "s1", promptId: 5, promptReplied: false, initialTail: "", settleMs: 50, abortSignal: ac.signal, onFrame: () => {} })).replied).toBe(false);
    const received: unknown[] = [];
    const waiting = waitForCancelSettlement({ child: cancelChild, sessionId: "s1", promptId: 5, promptReplied: false, initialTail: "", settleMs: 200, onFrame: frame => { if (frame.throwMe) throw new RangeError("oversized"); if (frame.sibling) received.push(frame.sibling); } });
    stdout.write('{"throwMe":true}\n{"jsonrpc":"2.0","id":5,"result":{"stopReason":"cancelled"}}\n');
    stdout.write('{"sibling":"late"}\n');
    expect((await waiting).replied).toBe(true); expect(received).toEqual(["late"]);
  });
});
