import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acpTerminal,
  buildCursorAcpPromptBlocks,
  classifyFrame,
  initializeFrame,
  mapCursorAcpUsage,
  mapCursorAcpUsageUpdate,
  parseConfigOptions,
  parseCursorModes,
  proveCursorModel,
  selectCursorSessionMode,
} from "../../src/adapters/cursor-acp/acp";
import {
  CURSOR_ACP_BIN_ENV,
  GROK_REFUSAL_MESSAGE,
  UNIFIED_GROK_REFUSAL_MESSAGE,
  clearCursorVersionCacheForTests,
  cursorInitializeRefusal,
  isGrokVersionOutput,
  parseCursorVersion,
  probeCursorVersion,
  resolveCursorBinary,
  sharesGrokBuildBinary,
} from "../../src/adapters/cursor-acp/binary";
import {
  CursorToolCatalogError,
  canonicalToolsKey,
  mintCursorToolCallId,
  stageCursorClientTools,
} from "../../src/adapters/cursor-acp/client-tools";
import {
  CursorConfigDirError,
  CursorCredentialReferenceError,
  cursorAcpProbeEnv,
  prepareCursorConfigDir,
  resolveCursorConfiguredApiKey,
} from "../../src/adapters/cursor-acp/env";
import { setProviderKeychainEntryFactoryForTests } from "../../src/providers/api-key-resolve";
import {
  CursorTodoTracker,
  buildCursorAskQuestionAnswer,
  buildCursorCreatePlanAnswer,
  handleCursorExtNotification,
  handleCursorExtRequest,
  parseCursorQuestions,
} from "../../src/adapters/cursor-acp/ext";
import { normalizeCursorToolCall } from "../../src/adapters/cursor-acp/mcp-identity";
import {
  CURSOR_SIGN_IN_HINT,
  classifyCursorAuthError,
  parseCursorListModels,
  parseCursorStatus,
} from "../../src/adapters/cursor-acp/probe";
import { canonicalHistoryPrefixHash } from "../../src/adapters/cursor-acp/session-cache";
import type { OcxMessage } from "../../src/types";

describe("cursor-acp binary & Grok Build refusal", () => {
  test("resolves absolute OPENCODEX_CURSOR_ACP_BIN override and rejects relative overrides", () => {
    expect(resolveCursorBinary({ [CURSOR_ACP_BIN_ENV]: "/opt/cursor/cursor-agent" }, () => null)).toBe("/opt/cursor/cursor-agent");
    expect(resolveCursorBinary({ [CURSOR_ACP_BIN_ENV]: "./relative/cursor-agent" }, () => "/usr/bin/cursor-agent")).toBeUndefined();
    expect(resolveCursorBinary({}, name => (name === "cursor-agent" ? "/usr/local/bin/cursor-agent" : null))).toBe("/usr/local/bin/cursor-agent");
  });

  test("parses version strings and detects Grok Build in --version and initialize responses", () => {
    expect(parseCursorVersion("cursor-agent v2026.12.01\n")).toBe("2026.12.01");
    expect(parseCursorVersion("1.2.3")).toBe("1.2.3");
    expect(parseCursorVersion("cursor-agent unknown")).toBeUndefined();
    expect(isGrokVersionOutput("grok 2026.12.01")).toBe(true);
    expect(isGrokVersionOutput("cursor-agent 2026.12.01")).toBe(false);

    expect(cursorInitializeRefusal({ agentInfo: { name: "grok", version: "2026.12.01" } })).toBe(GROK_REFUSAL_MESSAGE);
    expect(cursorInitializeRefusal({ agentInfo: { name: "agent", title: "Grok Build" } })).toBe(GROK_REFUSAL_MESSAGE);
    expect(cursorInitializeRefusal({ agentVersion: "grok-1.0" })).toBe(GROK_REFUSAL_MESSAGE);
    expect(cursorInitializeRefusal({ agentInfo: { name: "cursor-agent", version: "2026.12.01" } })).toBeUndefined();
  });

  test("detects unified Grok Build binary via SHA-256 or canonical path without executing grok", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-unified-"));
    try {
      const bin = join(dir, "bin");
      const other = join(dir, "other");
      const home = join(dir, "home");
      mkdirSync(bin, { recursive: true });
      mkdirSync(other, { recursive: true });
      mkdirSync(join(home, ".grok", "bin"), { recursive: true });
      const cursorBin = join(dir, "cursor-agent");
      writeFileSync(cursorBin, "unified-grok-build-bytes");
      writeFileSync(join(bin, "grok"), "unified-grok-build-bytes");
      writeFileSync(join(other, "grok"), "different-grok-bytes");

      expect(sharesGrokBuildBinary(cursorBin, { PATH: bin, HOME: home })).toBe(true);
      expect(sharesGrokBuildBinary(cursorBin, { PATH: other, HOME: home })).toBe(false);

      // Also detects under ~/.grok/bin even when PATH is empty
      writeFileSync(join(home, ".grok", "bin", "grok"), "unified-grok-build-bytes");
      expect(sharesGrokBuildBinary(cursorBin, { PATH: "", HOME: home })).toBe(true);

      clearCursorVersionCacheForTests();
      let ranVersion = false;
      const unifiedVerdict = await probeCursorVersion(cursorBin, async () => {
        ranVersion = true;
        return "2026.12.01"; // Does not even contain "grok" — unified binary check must still refuse!
      }, () => true);
      expect(ranVersion).toBe(false);
      expect(unifiedVerdict).toEqual({
        ok: false,
        reason: "grok_unified",
        message: UNIFIED_GROK_REFUSAL_MESSAGE,
      });

      clearCursorVersionCacheForTests();
      const standaloneVerdict = await probeCursorVersion(cursorBin, async () => "grok 2026.12.01", () => false);
      expect(standaloneVerdict).toEqual({
        ok: false,
        reason: "grok_binary",
        message: GROK_REFUSAL_MESSAGE,
        version: "2026.12.01",
      });

      // Adding or removing a byte-identical `grok` binary must override any cached version verdict immediately.
      clearCursorVersionCacheForTests();
      let unifiedPresent = false;
      expect(await probeCursorVersion(cursorBin, async () => "cursor-agent 2026.12.01", () => unifiedPresent)).toEqual({
        ok: true,
        version: "2026.12.01",
      });
      unifiedPresent = true;
      expect(await probeCursorVersion(cursorBin, async () => "cursor-agent 2026.12.01", () => unifiedPresent)).toEqual({
        ok: false,
        reason: "grok_unified",
        message: UNIFIED_GROK_REFUSAL_MESSAGE,
      });
      unifiedPresent = false;
      expect(await probeCursorVersion(cursorBin, async () => "cursor-agent 2026.12.01", () => unifiedPresent)).toEqual({
        ok: true,
        version: "2026.12.01",
      });
    } finally {
      clearCursorVersionCacheForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cursor-acp env hygiene & private CURSOR_CONFIG_DIR", () => {
  test("scrubs unrelated provider credentials, keeps CURSOR_API_KEY/CURSOR_AUTH_TOKEN, sets NO_COLOR=1", () => {
    const env = cursorAcpProbeEnv(
      { tmp: "/tmp/ws" },
      {
        hostEnv: {
          OPENAI_API_KEY: "sk-openai-secret",
          ANTHROPIC_API_KEY: "sk-ant-secret",
          GEMINI_API_KEY: "gemini-secret",
          XAI_API_KEY: "xai-secret",
          GOAT_SESSION_TOKEN: "goat-secret",
          CURSOR_API_KEY: "cur-host-key",
          CURSOR_AUTH_TOKEN: "cur-host-tok",
        },
        extraEnv: {
          DEEPSEEK_API_KEY: "ds-secret",
          CURSOR_CONFIG_DIR: "/hijack/dir",
        },
        configDir: "/private/home/cursor",
      },
    );
    expect(env.NO_COLOR).toBe("1");
    expect(env.CURSOR_API_KEY).toBe("cur-host-key");
    expect(env.CURSOR_AUTH_TOKEN).toBe("cur-host-tok");
    expect(env.CURSOR_CONFIG_DIR).toBe("/private/home/cursor");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.XAI_API_KEY).toBeUndefined();
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.GOAT_SESSION_TOKEN).toBeUndefined();

    // Explicit provider apiKey clears stray host CURSOR_AUTH_TOKEN so host token never overrides it.
    const explicitEnv = cursorAcpProbeEnv(
      { tmp: "/tmp/ws" },
      {
        hostEnv: { CURSOR_AUTH_TOKEN: "stray-host-token" },
        apiKey: "explicit-provider-key",
      },
    );
    expect(explicitEnv.CURSOR_API_KEY).toBe("explicit-provider-key");
    expect(explicitEnv.CURSOR_AUTH_TOKEN).toBeUndefined();

    // Resolves keychain:<id> references and refuses unresolved references instead of passing literals.
    const secrets = new Map<string, string>([["cursor-acp", "cur-keychain-secret"]]);
    setProviderKeychainEntryFactoryForTests((_service, account) => ({
      getPassword: () => secrets.get(account) ?? null,
      setPassword: v => { secrets.set(account, v); },
      deletePassword: () => secrets.delete(account),
    }));
    try {
      expect(resolveCursorConfiguredApiKey("keychain:cursor-acp")).toBe("cur-keychain-secret");
      expect(() => resolveCursorConfiguredApiKey("keychain:cursor-acp-missing")).toThrow(CursorCredentialReferenceError);
      expect(resolveCursorConfiguredApiKey(undefined)).toBeUndefined();
    } finally {
      setProviderKeychainEntryFactoryForTests(null);
    }
  });

  test("creates private 0700 CURSOR_CONFIG_DIR and refuses symlinked config dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-cfg-"));
    try {
      const home = join(dir, "profile-a");
      const prepared = await prepareCursorConfigDir(home);
      expect(prepared).toBe(join(home, "cursor"));
      if (process.platform !== "win32") {
        expect(statSync(prepared!).mode & 0o777).toBe(0o700);
      }

      if (process.platform !== "win32") {
        const symHome = join(dir, "profile-sym");
        const target = join(dir, "outside");
        mkdirSync(symHome, { recursive: true });
        mkdirSync(target, { recursive: true });
        chmodSync(target, 0o755);
        symlinkSync(target, join(symHome, "cursor"));
        await expect(prepareCursorConfigDir(symHome)).rejects.toBeInstanceOf(CursorConfigDirError);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cursor-acp probe parsers & auth classification", () => {
  test("parses cursor-agent status without guessing authentication", () => {
    expect(parseCursorStatus("Logged in as a@example.test\n")).toEqual({ status: "authenticated", email: "a@example.test" });
    expect(parseCursorStatus("✓ Signed in as Dev@Example.Test")).toEqual({ status: "authenticated", email: "Dev@Example.Test" });
    expect(parseCursorStatus("Not logged in")).toEqual({ status: "unauthenticated" });
    expect(parseCursorStatus("Logged out")).toEqual({ status: "unauthenticated" });
    expect(parseCursorStatus("connection timed out")).toEqual({ status: "unknown" });
  });

  test("parses cursor-agent --list-models rows with (default) and (current) tags", () => {
    const models = parseCursorListModels([
      "Available models:",
      "",
      "claude-4.5-sonnet - Claude 4.5 Sonnet (current) (default)",
      "gpt-5 - GPT 5",
      "bad id with spaces - Ignored",
      "only-tag - (default)",
    ].join("\n"));
    expect(models).toEqual([
      { id: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet", isDefault: true, isCurrent: true },
      { id: "gpt-5", name: "GPT 5", isDefault: false, isCurrent: false },
    ]);
  });

  test("classifies 401 and auth errors into actionable sign-in hints", () => {
    expect(classifyCursorAuthError({ code: 401 })).toBe(CURSOR_SIGN_IN_HINT);
    expect(classifyCursorAuthError({ code: -32000, message: "Authentication required" })).toBe(CURSOR_SIGN_IN_HINT);
    expect(classifyCursorAuthError({ code: -32603, message: "User is not logged in" })).toBe(CURSOR_SIGN_IN_HINT);
    expect(classifyCursorAuthError({ code: -32603, message: "HTTP 401 Unauthorized" })).toBe(CURSOR_SIGN_IN_HINT);
    expect(classifyCursorAuthError({ code: -32603, message: "internal error" })).toBeUndefined();
  });
});

describe("cursor-acp protocol framing, modes, extensions, mcp_identity, usage, and prefix hash", () => {
  test("initializeFrame advertises parameterizedModelPicker + subagents _meta and no fs/terminal capabilities", () => {
    const frame = initializeFrame(1, "2.100.0") as {
      params: { protocolVersion: number; clientCapabilities: Record<string, unknown> };
    };
    expect(frame.params.protocolVersion).toBe(1);
    expect(frame.params.clientCapabilities).toEqual({
      _meta: { parameterizedModelPicker: true, subagents: {} },
    });
    expect(frame.params.clientCapabilities).not.toHaveProperty("fs");
    expect(frame.params.clientCapabilities).not.toHaveProperty("terminal");
  });

  test("selects agent, plan (with ask fallback), and ask session modes", () => {
    const full = parseCursorModes({
      currentModeId: "ask",
      availableModes: [
        { id: "agent", name: "Agent" },
        { id: "ask", name: "Ask" },
        { id: "plan", name: "Plan" },
      ],
    });
    expect(selectCursorSessionMode("agent", full)).toBe("agent");
    expect(selectCursorSessionMode("plan", full)).toBe("plan");
    expect(selectCursorSessionMode("ask", full)).toBe("ask");

    const withoutPlan = parseCursorModes({
      currentModeId: "agent",
      availableModes: [
        { id: "agent", name: "Agent" },
        { id: "ask", name: "Ask" },
      ],
    });
    expect(selectCursorSessionMode("plan", withoutPlan)).toBe("ask");
  });

  test("handles cursor/update_todos (replace, merge, cancel, session binding), ask_question, and create_plan", () => {
    const tracker = new CursorTodoTracker();
    tracker.observeUpdate({
      sessionId: "sub-1",
      update: { sessionUpdate: "tool_call", toolCallId: "todo-call-1" },
    });
    const req1 = handleCursorExtRequest("cursor/update_todos", {
      toolCallId: "todo-call-1",
      merge: false,
      todos: [
        { id: "1", content: "Read code", status: "in_progress", priority: "high" },
        { id: "2", content: "Write tests", status: "pending" },
      ],
    }, tracker);
    expect(req1.handled).toBe(true);
    if (req1.handled) {
      expect(req1.response).toEqual({});
      expect(req1.todos?.sessionId).toBe("sub-1");
      expect(req1.todos?.entries).toHaveLength(2);
    }

    const notif = handleCursorExtNotification("cursor/update_todos", {
      sessionId: "sub-1",
      merge: true,
      todos: [
        { id: "1", content: "Read code", status: "completed" },
        { id: "2", content: "Write tests", status: "cancelled" },
        { id: "3", content: "Ship", status: "pending" },
      ],
    }, tracker);
    expect(notif?.entries).toEqual([
      { content: "Read code", status: "completed", priority: "medium" },
      { content: "Ship", status: "pending", priority: "medium" },
    ]);

    const qs = parseCursorQuestions({
      questions: [{ id: "q1", question: "Pick one", options: [{ id: "opt_a", label: "Alpha" }] }],
    });
    expect(buildCursorAskQuestionAnswer(qs, { q1: ["Alpha", "custom note"] })).toEqual({
      outcome: {
        outcome: "answered",
        answers: [{ questionId: "q1", selectedOptionIds: ["opt_a"], freeformText: "custom note" }],
      },
    });
    expect(buildCursorAskQuestionAnswer(qs, undefined)).toEqual({ outcome: { outcome: "cancelled" } });
    expect(buildCursorCreatePlanAnswer("accept")).toEqual({ outcome: { outcome: "accepted" } });
    expect(buildCursorCreatePlanAnswer("reject")).toEqual({ outcome: { outcome: "rejected" } });
    expect(buildCursorCreatePlanAnswer(undefined)).toEqual({ outcome: { outcome: "cancelled" } });
    expect(handleCursorExtRequest("cursor/task", {}, tracker)).toEqual({ handled: true, response: {} });
    expect(handleCursorExtRequest("fs/read_text_file", {}, tracker)).toEqual({ handled: false });
  });

  test("normalizes Cursor mcp_identity tool calls and permission fenced JSON", () => {
    const normalized = normalizeCursorToolCall({
      toolCallId: "mcp-1",
      kind: "other",
      title: "opencodex: read_file",
      rawInput: { providerIdentifier: "opencodex", toolName: "read_file", args: { path: "README.md" } },
    });
    expect(normalized?._meta).toEqual({ is_mcp_tool_call: true });
    expect(normalized?.rawInput).toEqual({
      server: "opencodex",
      tool: "read_file",
      arguments: { path: "README.md" },
    });

    const perm = normalizeCursorToolCall({
      toolCallId: "mcp-1",
      kind: "other",
      title: "opencodex: read_file",
      content: [{ type: "content", content: { type: "text", text: '```json\n{"path":"README.md"}\n```' } }],
    });
    expect(perm?.rawInput).toEqual({ path: "README.md" });

    // Does not clobber already-wrapped inputs
    const alreadyWrapped = normalizeCursorToolCall({
      toolCallId: "mcp-2",
      rawInput: { providerIdentifier: "opencodex", toolName: "x", server: "existing" },
    });
    expect(alreadyWrapped?._meta).toBeUndefined();
  });

  test("folds cachedRead/cachedWrite cleanly into inclusive OcxUsage and mints 37-char call IDs", () => {
    expect(mapCursorAcpUsage({ inputTokens: 100, outputTokens: 40, cachedRead: 300, cachedWrite: 50, thoughtTokens: 15 })).toEqual({
      inputTokens: 450,
      outputTokens: 40,
      cachedInputTokens: 300,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 50,
      reasoningOutputTokens: 15,
    });
    expect(mapCursorAcpUsageUpdate({ sessionUpdate: "usage_update", used: 1200, size: 200_000 })).toEqual({
      inputTokens: 1200,
      outputTokens: 0,
      contextTotalTokens: 1200,
    });

    const callId = mintCursorToolCallId();
    expect(callId).toMatch(/^call_[0-9a-f]{32}$/);
    expect(callId.length).toBe(37);
  });

  test("canonicalHistoryPrefixHash distinguishes toolCall IDs, toolResult isError, and significant whitespace", () => {
    const base: OcxMessage[] = [
      { role: "user", content: "run check", timestamp: 0 },
      { role: "assistant", content: [{ type: "toolCall", id: "call_11111111111111111111111111111111", name: "run", arguments: { cmd: "ls" } }], timestamp: 0 },
      { role: "toolResult", toolCallId: "call_11111111111111111111111111111111", content: "ok", isError: false, timestamp: 0 },
    ];
    const diffId: OcxMessage[] = [
      base[0]!,
      { role: "assistant", content: [{ type: "toolCall", id: "call_22222222222222222222222222222222", name: "run", arguments: { cmd: "ls" } }], timestamp: 0 },
      { role: "toolResult", toolCallId: "call_22222222222222222222222222222222", content: "ok", isError: false, timestamp: 0 },
    ];
    const diffError: OcxMessage[] = [
      base[0]!,
      base[1]!,
      { role: "toolResult", toolCallId: "call_11111111111111111111111111111111", content: "ok", isError: true, timestamp: 0 },
    ];
    const diffWhitespace: OcxMessage[] = [
      { role: "user", content: "  run check  ", timestamp: 0 },
      base[1]!,
      base[2]!,
    ];
    const diffToolResultWhitespace: OcxMessage[] = [
      base[0]!,
      base[1]!,
      { role: "toolResult", toolCallId: "call_11111111111111111111111111111111", content: "ok\n", isError: false, timestamp: 0 },
    ];
    expect(canonicalHistoryPrefixHash(base)).not.toBe(canonicalHistoryPrefixHash(diffId));
    expect(canonicalHistoryPrefixHash(base)).not.toBe(canonicalHistoryPrefixHash(diffError));
    expect(canonicalHistoryPrefixHash(base)).not.toBe(canonicalHistoryPrefixHash(diffWhitespace));
    expect(canonicalHistoryPrefixHash(base)).not.toBe(canonicalHistoryPrefixHash(diffToolResultWhitespace));

    // classifyFrame rejects malformed string error or dual result+error, preserves valid result: {}
    expect(classifyFrame({ jsonrpc: "2.0", id: 1, error: "bad-string-error" })).toEqual({ kind: "invalid" });
    expect(classifyFrame({ jsonrpc: "2.0", id: 1, result: {}, error: { code: -1 } })).toEqual({ kind: "invalid" });
    expect(classifyFrame({ jsonrpc: "2.0", id: 1, result: {} })).toEqual({ kind: "response", id: 1, result: {} });

    // canonicalToolsKey short-circuits toolChoice: "none" and bounds schema depth
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 80; i++) deep = { type: "object", properties: { nested: deep } };
    const deepParsed = {
      modelId: "cursor-acp/auto",
      stream: true,
      options: { toolChoice: "none" as const },
      context: {
        tools: [{ name: "deep", description: "deep", parameters: deep }],
        messages: [{ role: "user" as const, content: "hi", timestamp: 0 }],
      },
    };
    expect(canonicalToolsKey(deepParsed)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => canonicalToolsKey({ ...deepParsed, options: {} })).toThrow(CursorToolCatalogError);

    // Config options proof + stop reasons
    const state = parseConfigOptions([
      { id: "model", name: "Model", type: "select", currentValue: "gpt-5", options: [{ value: "gpt-5", name: "GPT 5" }] },
    ])!;
    expect(proveCursorModel(state, "selected", "gpt-5").ok).toBe(true);
    expect(acpTerminal("end_turn", false)).toEqual({ kind: "done" });
    expect(acpTerminal("max_tokens", false)).toEqual({ kind: "done", stopReason: "max_tokens" });
    expect(acpTerminal("refusal", false)).toEqual({ kind: "refusal" });
    expect(acpTerminal("max_turn_requests", false)).toEqual({ kind: "error", code: "cursor_acp_turn_limit" });

    // UTF-8 multi-byte + inline image marker preservation under prompt truncation
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const cjk = "한글테스트".repeat(40);
    const blocks = buildCursorAcpPromptBlocks(
      {
        modelId: "cursor-acp/auto",
        stream: true,
        options: {},
        context: {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: cjk },
                { type: "image", imageUrl: `data:image/png;base64,${pngBase64}` },
                { type: "text", text: cjk },
              ],
              timestamp: 0,
            },
          ],
        },
      },
      false,
      undefined,
      360,
    );
    expect(blocks.some(b => b.type === "image" && b.data === pngBase64)).toBe(true);
    const textBlocks = blocks.filter((b): b is { type: "text"; text: string } => b.type === "text");
    const totalTextBytes = textBlocks.reduce((sum, b) => sum + Buffer.byteLength(b.text, "utf8"), 0);
    expect(totalTextBytes).toBeLessThanOrEqual(360);
    expect(textBlocks.map(b => b.text).join("")).toContain("[...truncated...]");
    for (const block of textBlocks) {
      expect(block.text).not.toContain("\uFFFD");
    }
  });

  test("stageCursorClientTools strips toolSummary only when additionalProperties is false and skips catalog writes when writeCatalog is false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cursor-acp-tools-"));
    try {
      const staged = await stageCursorClientTools(
        {
          modelId: "cursor-acp/auto",
          stream: true,
          options: {},
          context: {
            tools: [
              {
                name: "strict_tool",
                description: "Strict schema",
                parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
              },
              {
                name: "open_tool",
                description: "Open schema",
                parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: { type: "string" } },
              },
            ],
            messages: [{ role: "user", content: "hi", timestamp: 0 }],
          },
        },
        dir,
        { writeCatalog: false },
      );
      expect(staged.servers).toEqual([]);
      const strictCap = staged.capture({
        toolCallId: "tc-strict",
        rawInput: { providerIdentifier: "opencodex", toolName: "strict_tool", args: { path: "a.ts", toolSummary: "Read a" } },
      });
      expect(strictCap?.args).toEqual({ path: "a.ts" });
      const openCap = staged.capture({
        toolCallId: "tc-open",
        rawInput: { providerIdentifier: "opencodex", toolName: "open_tool", args: { path: "a.ts", toolSummary: "Read a" } },
      });
      expect(openCap?.args).toEqual({ path: "a.ts", toolSummary: "Read a" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cursor-acp emits default reasoningLog on physical send for a new reasoning level", async () => {
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const { driveCursorTurn } = await import("../../src/adapters/cursor-acp/turn-driver");
    const { createTranslatorBudget } = await import("../../src/lib/translator-budget");
    const dir = mkdtempSync(join(tmpdir(), "cursor-acp-reason-"));
    try {
      const parsedReq = {
        modelId: "auto", stream: true, options: { reasoning: "future" },
        context: { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] },
      };
      const tools = await stageCursorClientTools(parsedReq, dir, { writeCatalog: false });
      const logs: unknown[] = [];
      let sends = 0;
      await driveCursorTurn({
        binary: "/bin/cursor", executableIdentity: "id", networkEnv: {},
        workspace: { dir, tmp: dir, remove: async () => {} },
        tools, parsed: parsedReq, requested: "auto", budgetBytes: 64_000,
        systemKey: "s", toolsKey: "t", profileKey: "p", desiredMode: "agent",
        clientVersion: "0.0.0", turnTimeoutMs: 5_000,
        incoming: {
          headers: new Headers(), translatorBudget: createTranslatorBudget(),
          onPhysicalSend: () => { sends++; },
          onReasoningLog: log => logs.push(log),
        },
        emit: () => {},
        spawnChild: () => {
          const child = new EventEmitter() as EventEmitter & { stdin: InstanceType<typeof PassThrough>; stdout: InstanceType<typeof PassThrough>; stderr: InstanceType<typeof PassThrough>; pid: number; exitCode: number | null; signalCode: null; kill: () => boolean };
          child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
          child.pid = 4141; child.exitCode = null; child.signalCode = null; child.kill = () => true;
          let buf = "";
          child.stdin.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
              const f = JSON.parse(buf.slice(0, idx)) as { id: number; method: string };
              buf = buf.slice(idx + 1);
              if (f.method === "initialize") child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1 } })}\n`);
              else if (f.method === "session/new") child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { sessionId: "s1", configOptions: [] } })}\n`);
              else if (f.method === "session/prompt") child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } })}\n`);
            }
          });
          return child as never;
        },
        reap: async () => {}, cleanup: async () => {},
      });
      expect(sends).toBe(1);
      expect(logs).toEqual([{ effectiveEffort: "default" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
