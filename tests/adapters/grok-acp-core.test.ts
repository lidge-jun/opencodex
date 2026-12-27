import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OcxParsedRequest } from "../../src/types";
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
  createPrivateTurnWorkspace,
  currentAcpSelection,
  ensurePrivateProfileDir,
  findAcpConfigSelector,
  mapAcpUsage,
  mapAcpUsageUpdate,
  matchAcpSelectValue,
  mintAcpToolCallId,
  parseAcpConfigOptions,
  reapAcpProcessTree,
  runBoundedCliCommand,
  trackAcpChild,
  validAcpProfileName,
  type AcpChildProcess,
  type AcpLiveChildHandle,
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
});
