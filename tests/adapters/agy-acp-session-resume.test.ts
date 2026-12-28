/**
 * Antigravity ACP adapter session resume tests driven against a scripted fake ACP child.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgyAcpAdapter, clearKeptSessionsForTests, keepSessionForTests, takeKeptSession,
} from "../../src/adapters/agy-acp/adapter";
import * as agyProfiles from "../../src/adapters/agy-acp/profiles";
import { ACP_TRUNCATION_NOTICE, MAX_ACP_PROMPT_BYTES } from "../../src/adapters/agy-acp/acp";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { AgyAcpTreeCleanupError, createTurnWorkspace, type AgyAcpChild } from "../../src/adapters/agy-acp/process";
import { runOptionalShutdownHooks, resetOptionalShutdownHooksForTests } from "../../src/lib/optional-shutdown-hooks";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { mintConnectionReplayScope, releaseConnectionReplayScope } from "../../src/responses/state/connection-scope";
import { acpResumeOwner } from "../../src/server/responses/replay-owner";
import { contextPrincipalIdOf, resolveDataPlaneAdmissionSecret } from "../../src/server/auth-cors";
import type { AdapterEvent } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import {
  FakeChild, OFFERED, fixtureResumeOwner, methods, modelOption, parsed, provider, run, script, terminal, thoughtOption, type Frame,
} from "../fixtures/agy-acp/harness";
import { useAgyDefaultHome } from "../helpers/agy-default-home";

useAgyDefaultHome();

afterEach(() => {
  clearAgyVersionCacheForTests();
  clearKeptSessionsForTests();
});

describe("session resume", () => {
  const tool = { name: "read_fixture", description: "Read a test fixture", parameters: { type: "object", properties: {} } };
  const call = { toolCallId: "local-1", name: "mcp_opencodex_read_fixture", rawInput: { toolSummary: "Read fixture" } };

  test("tool-call round followed by tool result sends session/resume when the first child exited and prompts with calls before results", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-resume-home-"));
    try {
      let promptId: unknown;
      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.context.messages = [{ role: "user", content: "ORIGINAL-USER-ASK" }];
      const first = await run(script((frame, api) => {
        if (frame.method === "session/prompt") {
          promptId = frame.id;
          api.notify({ sessionUpdate: "tool_call", ...call });
          return true;
        }
        if (frame.method === "session/cancel") {
          api.reply(promptId, { stopReason: "cancelled", usage: { inputTokens: 12, outputTokens: 4 } });
          api.exit(0);
          return true;
        }
      }, { resume: true }), {
        parsed: firstRequest,
        deps: { createWorkspace: () => createTurnWorkspace(fakeHome) },
      });
      const startEvent = first.events.find((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(startEvent).toBeDefined();
      expect(terminal(first)).toMatchObject([{ type: "done", stopReason: "tool_use", usage: { inputTokens: 12, outputTokens: 4 } }]);
      expect(existsSync(first.cwd)).toBe(true);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "ORIGINAL-USER-ASK" },
        { role: "assistant", content: [{ type: "toolCall", id: startEvent!.id, name: "read_fixture", arguments: {} }] },
        { role: "toolResult", toolCallId: startEvent!.id, toolName: "read_fixture", content: "TOOL-RESULT-PAYLOAD", isError: false },
      ];
      const second = await run(script(undefined, { resume: true }), {
        parsed: secondRequest,
        deps: { createWorkspace: () => createTurnWorkspace(fakeHome) },
      });
      expect(methods(second)).toContain("session/resume");
      expect(methods(second)).not.toContain("session/new");
      const resumeFrame = second.sent.find(f => f.method === "session/resume");
      expect(resumeFrame?.params.sessionId).toBe("s1");
      expect(second.cwd).toBe(first.cwd);
      const promptFrame = second.sent.find(f => f.method === "session/prompt");
      const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).toContain(`[call read_fixture id=${startEvent!.id}]`);
      expect(promptText).toContain("TOOL-RESULT-PAYLOAD");
      expect(promptText.indexOf(`[call read_fixture id=${startEvent!.id}]`)).toBeLessThan(promptText.indexOf("TOOL-RESULT-PAYLOAD"));
      expect(promptText).not.toContain("ORIGINAL-USER-ASK");
      expect(promptText).not.toContain("be brief");
      expect(terminal(second)).toMatchObject([{ type: "done" }]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  describe("tool-call resume requires the history before the call to be unchanged", () => {
    const callId = "call_compaction_fixture";
    const toolCall = { role: "assistant" as const, content: [{ type: "toolCall" as const, id: callId, name: "read_fixture", arguments: {} }] };
    const toolResult = { role: "toolResult" as const, toolCallId: callId, toolName: "read_fixture", content: "RESULT", isError: false };
    const originalHistory = [
      { role: "user" as const, content: "ORIGINAL-LONG-HISTORY" },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "earlier answer" }] },
      { role: "user" as const, content: "read the fixture" },
    ];
    const keptWithRemovalSignal = () => {
      const removed = Promise.withResolvers<void>();
      const workspace = { dir: "fixture", tmp: "fixture", remove: async () => { removed.resolve(); } };
      keepSessionForTests(fixtureResumeOwner, callId, "pre-compaction-session", workspace, "gemini-3.8-flash", originalHistory);
      return { workspace, removed: removed.promise };
    };
    const followUp = (messages: ReturnType<typeof parsed>["context"]["messages"]) => {
      const request = parsed();
      request.context.systemPrompt = [];
      request.context.messages = messages;
      return request;
    };

    test("an ordinary tool-result follow-up with the same earlier history resumes the kept session", () => {
      const { workspace } = keptWithRemovalSignal();
      const request = followUp([...structuredClone(originalHistory), toolCall, toolResult]);
      const resumed = takeKeptSession(request, request.modelId);
      expect(resumed?.sessionId).toBe("pre-compaction-session");
      expect(resumed?.workspace).toBe(workspace);
      expect(resumed?.delta.context.messages).toEqual([toolCall, toolResult]);
    });

    test("a compacted history that kept the last tool call starts fresh and retires the pre-compaction session", async () => {
      const { removed } = keptWithRemovalSignal();
      const compacted = followUp([
        { role: "user", content: "<summary>ORIGINAL-LONG-HISTORY condensed</summary>" },
        { role: "user", content: "read the fixture" },
        toolCall,
        toolResult,
      ]);
      expect(takeKeptSession(compacted, compacted.modelId)).toBeUndefined();
      await removed;
      const replay = followUp([...structuredClone(originalHistory), toolCall, toolResult]);
      expect(takeKeptSession(replay, replay.modelId)).toBeUndefined();
    });

    test("an earlier history whose tool results swapped calls starts fresh and retires the kept session", async () => {
      const pair = (firstCall: string, secondCall: string) => [
        { role: "assistant" as const, content: [
          { type: "toolCall" as const, id: "call_a", name: "read_fixture", arguments: {} },
          { type: "toolCall" as const, id: "call_b", name: "read_fixture", arguments: {} },
        ] },
        { ...toolResult, toolCallId: firstCall, content: "one" },
        { ...toolResult, toolCallId: secondCall, content: "two" },
      ];
      const removed = Promise.withResolvers<void>();
      const workspace = { dir: "fixture", tmp: "fixture", remove: async () => { removed.resolve(); } };
      keepSessionForTests(fixtureResumeOwner, callId, "associated-session", workspace, "gemini-3.8-flash",
        [...originalHistory, ...pair("call_a", "call_b")]);
      const swapped = followUp([...structuredClone(originalHistory), ...pair("call_b", "call_a"), toolCall, toolResult]);
      expect(takeKeptSession(swapped, swapped.modelId)).toBeUndefined();
      await removed.promise;
    });

    test("a compacted history that starts with the kept tool call starts fresh and retires the pre-compaction session", async () => {
      const { removed } = keptWithRemovalSignal();
      const compacted = followUp([toolCall, toolResult]);
      expect(takeKeptSession(compacted, compacted.modelId)).toBeUndefined();
      await removed;
    });

    test("a real tool-call turn records its own request history, so the next tool-result turn resumes and a compacted one does not", async () => {
      const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-compaction-home-"));
      try {
        let promptId: unknown;
        const firstRemoved = Promise.withResolvers<void>();
        const firstWorkspace = async () => {
          const created = await createTurnWorkspace(fakeHome);
          return { ...created, remove: async () => { await created.remove(); firstRemoved.resolve(); } };
        };
        const toolCatalog = [{ name: "read_fixture", description: "Read a test fixture", parameters: { type: "object", properties: {} } }];
        const firstRequest = followUp(structuredClone(originalHistory));
        firstRequest.context.tools = toolCatalog;
        const first = await run(script((frame, api) => {
          if (frame.method === "session/prompt") {
            promptId = frame.id;
            api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", name: "mcp_opencodex_read_fixture", rawInput: { toolSummary: "Read fixture" } });
            return true;
          }
          if (frame.method === "session/cancel") {
            api.reply(promptId, { stopReason: "cancelled" });
            api.exit(0);
            return true;
          }
        }, { resume: true }), { parsed: firstRequest, deps: { createWorkspace: firstWorkspace } });
        const minted = first.events.find((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start")!.id;
        const mintedCall = { role: "assistant" as const, content: [{ type: "toolCall" as const, id: minted, name: "read_fixture", arguments: {} }] };
        const mintedResult = { ...toolResult, toolCallId: minted };

        const compacted = followUp([{ role: "user", content: "<summary>condensed</summary>" }, mintedCall, mintedResult]);
        compacted.context.tools = toolCatalog;
        const fresh = await run(script(undefined, { resume: true }), { parsed: compacted, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } });
        expect(methods(fresh)).toContain("session/new");
        expect(methods(fresh)).not.toContain("session/resume");
        await firstRemoved.promise;
        expect(existsSync(first.cwd)).toBe(false);
      } finally {
        clearKeptSessionsForTests();
        await removeTreeWithRetry(fakeHome);
      }
    });
  });

  test("end_turn reply resumes for matching history and does not resume when earlier history differs", async () => {
    const firstRequest = parsed();
    firstRequest.context.messages = [
      { role: "user", content: "topic alpha" },
      { role: "assistant", content: [{ type: "text", text: "ack alpha" }] },
      { role: "user", content: "continue" },
    ];
    const first = await run(script(undefined, { resume: true }), { parsed: firstRequest });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);
    expect(first.removed).toBe(false);

    // Different earlier history sharing the same last user text ("continue") and assistant reply ("hello").
    const otherConversation = parsed();
    otherConversation.context.messages = [
      { role: "user", content: "topic beta" },
      { role: "assistant", content: [{ type: "text", text: "ack beta" }] },
      { role: "user", content: "continue" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next step" },
    ];
    const mismatched = await run(script(undefined, { resume: true }), { parsed: otherConversation });
    expect(methods(mismatched)).toContain("session/new");
    expect(methods(mismatched)).not.toContain("session/resume");

    // Matching full history consumes the kept session and reuses its live child directly.
    const sameConversation = parsed();
    sameConversation.context.messages = [
      { role: "user", content: "topic alpha" },
      { role: "assistant", content: [{ type: "text", text: "ack alpha" }] },
      { role: "user", content: "continue" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next step" },
    ];
    const resumed = await run(script(undefined, { resume: true }), { parsed: sameConversation });
    expect(resumed.spawned).toBe(0);
    expect(methods(first)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"]);
    const promptFrame = first.sent.filter(f => f.method === "session/prompt")[1];
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("next step");
    expect(promptText).not.toContain("topic alpha");

    // Replaying the same request a second time does not reuse the consumed entry.
    const replay = await run(script(undefined, { resume: true }), { parsed: sameConversation });
    expect(methods(replay)).toContain("session/new");
    expect(methods(replay)).not.toContain("session/resume");
  });

  test("isolates end-turn sessions with identical history and cleans up an unowned turn", async () => {
    const a = await run(script(undefined, { resume: true }), { parsed: parsed() });
    const other = { key: "another-owner", signal: new AbortController().signal };
    const b = await run(script(undefined, { resume: true }), { parsed: parsed({ _acpResumeOwner: other }) });
    const followUp = parsed();
    followUp.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "next" });
    const fresh = await run(script(undefined, { resume: true }), { parsed: { ...followUp, _acpResumeOwner: undefined } });
    expect(methods(fresh)).toContain("session/new");
    expect(fresh.removed).toBe(true);
    expect((await run(script(), { parsed: followUp })).spawned).toBe(0);
    expect((await run(script(), { parsed: { ...followUp, _acpResumeOwner: other } })).spawned).toBe(0);
    for (const first of [a, b]) expect(methods(first).filter(method => method === "session/prompt")).toHaveLength(2);
  });

  test("a fresh or separate conversation replays the original request and tool result without consuming the owner's session", async () => {
    const workspace = { dir: "fixture", tmp: "fixture", remove: async () => {} };
    const followUp = parsed();
    keepSessionForTests(fixtureResumeOwner, "fixture-call", "fixture-session", workspace, followUp.modelId,
      [{ role: "user", content: "fixture original request" }]);
    followUp.context.systemPrompt = [];
    followUp.context.messages = [
      { role: "user", content: "fixture original request" },
      { role: "assistant", content: [{ type: "toolCall", id: "fixture-call", name: "read_fixture", arguments: {} }] },
      { role: "toolResult", toolName: "read_fixture", toolCallId: "fixture-call", content: "fixture result", isError: false },
    ];
    for (const owner of [undefined, { key: "another-owner", signal: new AbortController().signal }]) {
      const fresh = await run(script(undefined, { resume: true }), { parsed: { ...followUp, _acpResumeOwner: owner } });
      expect(methods(fresh)).toContain("session/new");
      expect(methods(fresh)).not.toContain("session/resume");
      expect(terminal(fresh)).toMatchObject([{ type: "done" }]);
      const prompt = fresh.sent.find(frame => frame.method === "session/prompt")?.params.prompt[0].text;
      expect(prompt).toContain("fixture original request");
      expect(prompt).toContain("read_fixture");
      expect(prompt).toContain("fixture result");
    }
    expect(takeKeptSession(followUp, followUp.modelId)?.workspace).toBe(workspace);
  });

  test("credential revocation cleans the retained workspace and refuses a late registration", async () => {
    const lifetime = new AbortController();
    const config = { apiKeys: [{ id: "mock", name: "mock", key: "test-acp-credential", createdAt: "2026-01-01" }] };
    const principal = contextPrincipalIdOf(resolveDataPlaneAdmissionSecret(config.apiKeys[0]!.key, config) ?? undefined)!;
    const connection = { id: "fixture-generation", thread: "fixture-thread", lifetime, owner: { principal } };
    const owner = acpResumeOwner(principal, connection.thread, connection, config)!;
    let removed = 0;
    const workspace = { dir: "fixture", tmp: "fixture", remove: async () => { removed++; } };
    keepSessionForTests(owner, "fixture-call", "fixture-session", workspace, "fixture-model");
    expect(acpResumeOwner(principal, connection.thread, connection, { apiKeys: [] })).toBeUndefined();
    expect(owner.signal.aborted).toBe(true);
    await Promise.resolve();
    expect(removed).toBe(1);
    keepSessionForTests(owner, "late-call", "late-session", workspace, "fixture-model");
    await Promise.resolve();
    expect(removed).toBe(2);
  });

  test("one keyless loopback socket continues its turn and retires its workspace once its connection proof is gone", async () => {
    const thread = "fixture-thread";
    const scope = mintConnectionReplayScope(thread)!;
    const connection = { id: "fixture-generation", thread, lifetime: new AbortController(), owner: { loopbackScope: scope } };
    const resolveOwner = () => acpResumeOwner(undefined, thread, connection, { apiKeys: [] });
    const cleanup = Promise.withResolvers<void>();
    let removals = 0;
    await run(script(undefined, { resume: true }), {
      parsed: parsed({ _acpResumeOwner: resolveOwner() }),
      deps: { createWorkspace: async () => ({
        dir: "fixture", tmp: "fixture", remove: async () => { removals++; cleanup.resolve(); },
      }) },
    });
    const followUp = parsed({ _acpResumeOwner: resolveOwner() });
    followUp.context.messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "next" });
    const resumed = await run(script(), { parsed: followUp });
    expect(resumed.spawned).toBe(0);
    expect(terminal(resumed)).toMatchObject([{ type: "done" }]);
    expect(removals).toBe(0);
    releaseConnectionReplayScope(scope);
    expect(resolveOwner()).toBeUndefined();
    expect(followUp._acpResumeOwner?.signal.aborted).toBe(true);
    await cleanup.promise;
    expect(removals).toBe(1);
  });

  test("concurrent identical follow-ups claim a retained end-turn session once", async () => {
    const first = await run(script(undefined, { resume: true }), { parsed: parsed() });
    const followUp = parsed();
    followUp.context.messages = [
      { role: "user", content: "hi there" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next" },
    ];
    const results = await Promise.all([
      run(script(undefined, { resume: true }), { parsed: followUp }),
      run(script(undefined, { resume: true }), { parsed: followUp }),
    ]);
    expect(results.map(result => result.spawned).sort()).toEqual([0, 1]);
    expect(methods(first).filter(method => method === "session/prompt")).toHaveLength(2);
    expect(results.every(result => terminal(result).some(event => event.type === "done"))).toBe(true);
  });

  test("concurrent tool-result follow-ups claim a retained tool session once", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-claim-"));
    let promptId: unknown;
    let firstPrompt = true;
    const firstRequest = parsed();
    firstRequest.context.tools = [tool];
    const first = await run(script((frame, api) => {
      if (frame.method === "session/prompt" && firstPrompt) { firstPrompt = false; promptId = frame.id; api.notify({ sessionUpdate: "tool_call", ...call }); return true; }
      if (frame.method === "session/cancel") { api.reply(promptId, { stopReason: "cancelled" }); return true; }
    }, { resume: true }), { parsed: firstRequest, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } });
    const start = first.events.find((event): event is Extract<AdapterEvent, { type: "tool_call_start" }> => event.type === "tool_call_start")!;
    expect(start).toBeDefined();
    const followUp = parsed();
    followUp.context.tools = [tool];
    followUp.context.messages = [
      { role: "user", content: "hi there" },
      { role: "assistant", content: [{ type: "toolCall", id: start.id, name: "read_fixture", arguments: {} }] },
      { role: "toolResult", toolCallId: start.id, toolName: "read_fixture", content: "result", isError: false },
    ];
    const results = await Promise.all([
      run(script(undefined, { resume: true }), { parsed: followUp, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } }),
      run(script(undefined, { resume: true }), { parsed: followUp, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } }),
    ]);
    expect(results.map(result => result.spawned).sort()).toEqual([0, 1]);
    expect(results.every(result => terminal(result).some(event => event.type === "done"))).toBe(true);
    clearKeptSessionsForTests();
    await removeTreeWithRetry(fakeHome);
  });

  test("a retained process does not carry usage snapshots into the next turn", async () => {
    let prompts = 0;
    const first = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      prompts++;
      if (prompts === 1) {
        api.notify({ sessionUpdate: "usage_update", used: 9600, usage: { inputTokens: 5500, outputTokens: 100, cachedReadTokens: 4000 } });
      }
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }, { resume: true }), { parsed: parsed() });
    expect(terminal(first)).toMatchObject([{ type: "done", usage: { inputTokens: 9500, cacheReadInputTokens: 4000 } }]);
    const followUp = parsed();
    followUp.context.messages = [
      { role: "user", content: "hi there" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next" },
    ];
    const second = await run(script(undefined, { resume: true }), { parsed: followUp });
    expect(second.spawned).toBe(0);
    expect(terminal(second)).toEqual([{ type: "done" }]);
  });

  test("a changed forwarded CA environment replaces a retained process", async () => {
    const previous = process.env.SSL_CERT_FILE;
    try {
      process.env.SSL_CERT_FILE = "/tmp/ocx-test-ca-one";
      const first = await run(script(undefined, { resume: true }), { parsed: parsed() });
      expect(first.env.SSL_CERT_FILE).toBe("/tmp/ocx-test-ca-one");
      process.env.SSL_CERT_FILE = "/tmp/ocx-test-ca-two";
      const followUp = parsed();
      followUp.context.messages = [
        { role: "user", content: "hi there" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "next" },
      ];
      const second = await run(script(undefined, { resume: true }), { parsed: followUp });
      expect(second.spawned).toBe(1);
      expect(second.env.SSL_CERT_FILE).toBe("/tmp/ocx-test-ca-two");
      expect(methods(second)).toContain("session/new");
    } finally {
      if (previous === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = previous;
    }
  });

  test("session/resume error falls back to session/new with full replay", async () => {
    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "FIRST-TURN-HISTORY" }];
    await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      api.exit(0);
      return true;
    }, { resume: true }), { parsed: firstRequest });

    const followUp = parsed();
    followUp.context.messages = [
      { role: "user", content: "FIRST-TURN-HISTORY" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "FOLLOW-UP-QUESTION" },
    ];
    const fallback = await run(script((frame, api) => {
      if (frame.method === "session/resume") {
        api.error(frame.id, -32002, "session not found");
        return true;
      }
    }, { resume: true }), { parsed: followUp });
    expect(methods(fallback)).toContain("session/resume");
    expect(methods(fallback)).toContain("session/new");
    const promptFrame = fallback.sent.find(f => f.method === "session/prompt");
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("FIRST-TURN-HISTORY");
    expect(promptText).toContain("FOLLOW-UP-QUESTION");
    expect(promptText).toContain("be brief");
    expect(terminal(fallback)).toMatchObject([{ type: "done" }]);
  });

  test("unminted and native tool IDs start a fresh session", async () => {
    for (const id of ["call_not_minted", "1"]) {
      const request = parsed();
      request.context.messages = [
        { role: "user", content: "question" },
        { role: "assistant", content: [{ type: "toolCall", id, name: "read_fixture", arguments: {} }] },
        { role: "toolResult", toolCallId: id, toolName: "read_fixture", content: "result", isError: false },
      ];
      const result = await run(script(undefined, { resume: true }), { parsed: request });
      expect(methods(result)).toContain("session/new");
      expect(methods(result)).not.toContain("session/resume");
    }
  });

  test("does not send session/resume when sessionCapabilities.resume is not advertised", async () => {
    let removed = false;
    keepSessionForTests(fixtureResumeOwner, "call_kept_1", "s-kept", {
      dir: "/tmp/ocx-agy-acp-kept",
      tmp: "/tmp/ocx-agy-acp-kept/.tmp",
      remove: async () => { removed = true; },
    }, "gemini-3.8-flash");

    const followUp = parsed();
    followUp.context.systemPrompt = [];
    followUp.context.messages = [
      { role: "user", content: "ORIGINAL-ASK" },
      { role: "assistant", content: [{ type: "toolCall", id: "call_kept_1", name: "read_fixture", arguments: {} }] },
      { role: "toolResult", toolCallId: "call_kept_1", toolName: "read_fixture", content: "RESULT", isError: false },
    ];
    const result = await run(script(undefined, { resume: false }), { parsed: followUp });
    expect(methods(result)).not.toContain("session/resume");
    expect(methods(result)).toContain("session/new");
    const promptFrame = result.sent.find(f => f.method === "session/prompt");
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("ORIGINAL-ASK");
    expect(promptText).toContain("RESULT");
    expect(removed).toBe(true);
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });

  test("captures sibling tool calls (failed after cancel) in order, reuses the live child, and sends calls before results", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-parallel-"));
    try {
      let spawns = 0;
      let reaped = 0;
      const sent: Frame[] = [];
      let promptCount = 0;
      let firstPromptId: unknown;
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              if (promptCount === 1) {
                firstPromptId = frame.id;
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { path: "a" } });
                return true;
              }
              api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all three read" } });
              api.reply(frame.id, { stopReason: "end_turn" });
              return true;
            }
            if (frame.method === "session/cancel") {
              api.batch([
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "failed", name: call.name, rawInput: { path: "b" } } } },
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-3", status: "failed", name: call.name, rawInput: { path: "c" } } } },
                { jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled", usage: { inputTokens: 20, outputTokens: 5 } } },
              ]);
              return true;
            }
          }, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.context.messages = [{ role: "user", content: "ORIGINAL-ASK" }];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );

      expect(spawns).toBe(1);
      expect(reaped).toBe(0);
      const starts = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      const deltas = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(starts).toHaveLength(3);
      expect(deltas.map(d => JSON.parse(d.arguments).path)).toEqual(["a", "b", "c"]);
      expect(firstEvents.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", usage: { inputTokens: 20, outputTokens: 5 } });

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "ORIGINAL-ASK" },
        { role: "assistant", content: starts.map((s, i) => ({ type: "toolCall", id: s.id, name: "read_fixture", arguments: { path: ["a", "b", "c"][i] } })) },
        { role: "toolResult", toolCallId: starts[0]!.id, toolName: "read_fixture", content: "RESULT-A", isError: false },
        { role: "toolResult", toolCallId: starts[1]!.id, toolName: "read_fixture", content: "RESULT-B", isError: false },
        { role: "toolResult", toolCallId: starts[2]!.id, toolName: "read_fixture", content: "RESULT-C", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );

      expect(spawns).toBe(1);
      expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/new", "session/prompt", "session/cancel", "session/prompt",
      ]);
      const secondPrompt = sent.filter(f => f.method === "session/prompt")[1];
      const promptText = secondPrompt?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).not.toContain("ORIGINAL-ASK");
      for (const s of starts) expect(promptText).toContain(`[call read_fixture id=${s.id}]`);
      expect(promptText.indexOf(`[call read_fixture id=${starts[2]!.id}]`)).toBeLessThan(promptText.indexOf("RESULT-A"));
      expect(promptText).toContain("RESULT-B");
      expect(promptText).toContain("RESULT-C");
      expect(secondEvents.at(-1)).toEqual({ type: "done" });
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("tracks model changes during cancellation before reusing the child", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-parallel-"));
    try {
      let spawns = 0;
      let reaped = 0;
      const sent: Frame[] = [];
      let promptCount = 0;
      let firstPromptId: unknown;
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              if (promptCount === 1) {
                firstPromptId = frame.id;
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { path: "a" } });
                return true;
              }
              api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all three read" } });
              api.reply(frame.id, { stopReason: "end_turn" });
              return true;
            }
            if (frame.method === "session/cancel") {
              api.batch([
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: [modelOption("gemini-4-argon", OFFERED), thoughtOption("high")] } } },
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "failed", name: call.name, rawInput: { path: "b" } } } },
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-3", status: "failed", name: call.name, rawInput: { path: "c" } } } },
                { jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled", usage: { inputTokens: 20, outputTokens: 5 } } },
              ]);
              return true;
            }
          }, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.context.messages = [{ role: "user", content: "ORIGINAL-ASK" }];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );

      expect(spawns).toBe(1);
      expect(reaped).toBe(0);
      const starts = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      const deltas = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(starts).toHaveLength(3);
      expect(deltas.map(d => JSON.parse(d.arguments).path)).toEqual(["a", "b", "c"]);
      expect(firstEvents.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", usage: { inputTokens: 20, outputTokens: 5 } });

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "ORIGINAL-ASK" },
        { role: "assistant", content: starts.map((s, i) => ({ type: "toolCall", id: s.id, name: "read_fixture", arguments: { path: ["a", "b", "c"][i] } })) },
        { role: "toolResult", toolCallId: starts[0]!.id, toolName: "read_fixture", content: "RESULT-A", isError: false },
        { role: "toolResult", toolCallId: starts[1]!.id, toolName: "read_fixture", content: "RESULT-B", isError: false },
        { role: "toolResult", toolCallId: starts[2]!.id, toolName: "read_fixture", content: "RESULT-C", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );

      expect(spawns).toBe(1);
      expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/new", "session/prompt", "session/cancel", "session/set_config_option", "session/prompt",
      ]);
      const secondPrompt = sent.filter(f => f.method === "session/prompt")[1];
      const promptText = secondPrompt?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).not.toContain("ORIGINAL-ASK");
      for (const s of starts) expect(promptText).toContain(`[call read_fixture id=${s.id}]`);
      expect(promptText.indexOf(`[call read_fixture id=${starts[2]!.id}]`)).toBeLessThan(promptText.indexOf("RESULT-A"));
      expect(promptText).toContain("RESULT-B");
      expect(promptText).toContain("RESULT-C");
      expect(secondEvents.at(-1)).toEqual({ type: "done" });
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("ignores a sibling tool call id already reported earlier in the session", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-seen-"));
    try {
      let promptCount = 0;
      let activePromptId: unknown;
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => {},
        spawn: () => {
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              activePromptId = frame.id;
              if (promptCount === 1) {
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { step: 1 } });
              } else {
                // Re-announce local-2 from turn 1 alongside a genuinely new local-3.
                api.batch([
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "in_progress", name: call.name, rawInput: { step: 2 } } } },
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-3", status: "in_progress", name: call.name, rawInput: { step: 3 } } } },
                ]);
              }
              return true;
            }
            if (frame.method === "session/cancel") {
              if (promptCount === 1) {
                api.batch([
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "failed", name: call.name, rawInput: { step: 2 } } } },
                  { jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } },
                ]);
              } else {
                api.batch([
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-1", status: "failed", name: call.name, rawInput: { step: 1 } } } },
                  { jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } },
                ]);
              }
              return true;
            }
          }, { resume: true })(child, []);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );
      const firstStarts = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(firstStarts).toHaveLength(2);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "hi there" },
        { role: "assistant", content: firstStarts.map(s => ({ type: "toolCall", id: s.id, name: "read_fixture", arguments: {} })) },
        { role: "toolResult", toolCallId: firstStarts[0]!.id, toolName: "read_fixture", content: "ok1", isError: false },
        { role: "toolResult", toolCallId: firstStarts[1]!.id, toolName: "read_fixture", content: "ok2", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );
      const secondDeltas = secondEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(secondDeltas.map(d => JSON.parse(d.arguments).step)).toEqual([3]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("takes the cold path with a new spawn when the client tool catalog changes", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-tools-change-"));
    try {
      let spawns = 0;
      let reaped = 0;
      const sentPerSpawn: Frame[][] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const sent: Frame[] = [];
          sentPerSpawn.push(sent);
          const child = new FakeChild();
          script(undefined, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.context.messages = [{ role: "user", content: "first turn" }];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(1);
      expect(reaped).toBe(0);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool, { name: "write_fixture", description: "Write a fixture", parameters: { type: "object", properties: {} } }];
      secondRequest.context.messages = [
        { role: "user", content: "first turn" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "second turn" },
      ];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(2);
      expect(reaped).toBe(1);
      expect(sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/resume", "session/prompt",
      ]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("client tool instruction encourages parallel independent calls instead of one at a time", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-tool-instr-"));
    try {
      const request = parsed();
      request.context.tools = [tool];
      const h = await run(script(), {
        parsed: request,
        deps: { createWorkspace: () => createTurnWorkspace(fakeHome) },
      });
      const promptFrame = h.sent.find(f => f.method === "session/prompt");
      const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).not.toContain("one client tool at a time");
      expect(promptText).toContain("Call independent client tools together in one step");
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("takes the cold path with a new spawn when toolChoice changes", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-toolchoice-"));
    try {
      let spawns = 0;
      let reaped = 0;
      const sentPerSpawn: Frame[][] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const sent: Frame[] = [];
          sentPerSpawn.push(sent);
          const child = new FakeChild();
          script(undefined, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.options.toolChoice = "auto";
      firstRequest.context.messages = [{ role: "user", content: "first turn" }];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(1);
      expect(reaped).toBe(0);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.options.toolChoice = "none";
      secondRequest.context.messages = [
        { role: "user", content: "first turn" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "second turn" },
      ];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(2);
      expect(reaped).toBe(1);
      expect(sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/resume", "session/prompt",
      ]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("end_turn key distinguishes non-text parts while ignoring thinking parts", async () => {
    const imgA = { type: "image" as const, imageUrl: "data:image/png;base64,AAAA" };
    const imgB = { type: "image" as const, imageUrl: "data:image/png;base64,BBBB" };
    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", timestamp: 0, content: [{ type: "text", text: "describe" }, imgA] }];
    const first = await run(script(undefined, { resume: true, image: true }), { parsed: firstRequest });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);

    // Same text but a different inline image must not reuse the kept session.
    const changedImage = parsed();
    changedImage.context.messages = [
      { role: "user", timestamp: 0, content: [{ type: "text", text: "describe" }, imgB] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "follow up" },
    ];
    const mismatched = await run(script(undefined, { resume: true, image: true }), { parsed: changedImage });
    expect(methods(mismatched)).toContain("session/new");
    expect(methods(mismatched)).not.toContain("session/resume");

    // Same image with a thinking block in the assistant message still matches and reuses the live child.
    const sameImage = parsed();
    sameImage.context.messages = [
      { role: "user", timestamp: 0, content: [{ type: "text", text: "describe" }, imgA] },
      { role: "assistant", content: [{ type: "thinking", thinking: "ignored" }, { type: "text", text: "hello" }] },
      { role: "user", content: "follow up" },
    ];
    const resumed = await run(script(undefined, { resume: true, image: true }), { parsed: sameImage });
    expect(resumed.spawned).toBe(0);
    expect(methods(first)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"]);
  });

  test("drops kept session and live child when selected agy account changes", async () => {
    let launch = { args: ["--gemini-dir", "/tmp/acct-a"], env: { GEMINI_HOME: "/tmp/acct-a" } };
    const launchSpy = spyOn(agyProfiles, "launchForProfile").mockImplementation(() => launch);
    try {
      let spawns = 0;
      let reaped = 0;
      const sentPerSpawn: Frame[][] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.18" }),
        createWorkspace: async () => ({ dir: "/tmp/ocx-agy-acp-acct", tmp: "/tmp/ocx-agy-acp-acct/.tmp", remove: async () => {} }),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const sent: Frame[] = [];
          sentPerSpawn.push(sent);
          const child = new FakeChild();
          script(undefined, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.messages = [{ role: "user", content: "ACCOUNT-A-HISTORY" }];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(1);
      expect(reaped).toBe(0);

      launch = { args: ["--gemini-dir", "/tmp/acct-b"], env: { GEMINI_HOME: "/tmp/acct-b" } };
      const secondRequest = parsed();
      secondRequest.context.messages = [
        { role: "user", content: "ACCOUNT-A-HISTORY" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "second turn" },
      ];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(2);
      expect(reaped).toBe(1);
      const secondMethods = sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method);
      expect(secondMethods).toContain("session/new");
      expect(secondMethods).not.toContain("session/resume");
      const promptFrame = sentPerSpawn[1]!.find(f => f.method === "session/prompt");
      const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).toContain("ACCOUNT-A-HISTORY");
    } finally {
      launchSpy.mockRestore();
      clearKeptSessionsForTests();
    }
  });

  test("does not reuse or delete kept sessions when system text changes", async () => {
    const firstRequest = parsed();
    firstRequest.context.systemPrompt = ["sys-alpha"];
    firstRequest.context.messages = [{ role: "user", content: "hello alpha" }];
    const first = await run(script(undefined, { resume: true }), { parsed: firstRequest });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);

    // Different system text must miss without deleting the kept entry.
    const differentSystem = parsed();
    differentSystem.context.systemPrompt = ["sys-beta"];
    differentSystem.context.messages = [
      { role: "user", content: "hello alpha" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next" },
    ];
    const missed = await run(script(undefined, { resume: true }), { parsed: differentSystem });
    expect(methods(missed)).toContain("session/new");
    expect(methods(missed)).not.toContain("session/resume");

    // Original system text still finds and reuses the live kept session.
    const sameSystem = parsed();
    sameSystem.context.systemPrompt = ["sys-alpha"];
    sameSystem.context.messages = differentSystem.context.messages;
    const resumed = await run(script(undefined, { resume: true }), { parsed: sameSystem });
    expect(resumed.spawned).toBe(0);
    expect(methods(first)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"]);
  });

  test("reaps retained child when proxy shutdown hooks run", async () => {
    resetOptionalShutdownHooksForTests();
    let reaped = 0;
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => ({ dir: "/tmp/ocx-agy-shutdown", tmp: "/tmp/ocx-agy-shutdown/.tmp", remove: async () => {} }),
      reap: async () => { reaped++; },
      spawn: () => { const child = new FakeChild(); script(undefined, { resume: true })(child, []); return child as unknown as AgyAcpChild; },
    });
    try {
      await runWithRequestPeer({ local: true }, () => adapter.runTurn!(parsed(), { headers: new Headers(), translatorBudget: undefined as never }, () => {}));
      expect(reaped).toBe(0);
      expect(await runOptionalShutdownHooks()).toBe(true);
      expect(reaped).toBe(1);
    } finally { resetOptionalShutdownHooksForTests(); }
  });

  test("tracks idle config_option_update so the next turn re-selects the requested model", async () => {
    let liveChild: FakeChild | undefined;
    const sent: Frame[] = [];
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => ({ dir: "/tmp/ocx-agy-idle-cfg", tmp: "/tmp/ocx-agy-idle-cfg/.tmp", remove: async () => {} }),
      reap: async () => {},
      spawn: () => {
        const child = new FakeChild();
        liveChild = child;
        script(undefined, { resume: true })(child, sent);
        return child as unknown as AgyAcpChild;
      },
    });

    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "turn 1" }];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );

    // Emit a config_option_update while the child sits idle between turns.
    liveChild!.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [modelOption("gemini-4-argon", OFFERED), thoughtOption("high")],
        },
      },
    }) + "\n");

    const secondRequest = parsed();
    secondRequest.context.messages = [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "turn 2" },
    ];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
      "initialize", "session/new", "session/prompt", "session/set_config_option", "session/prompt",
    ]);
  });

  test("falls back to cold resume after an idle config_option_update without configOptions", async () => {
    let spawns = 0;
    let liveChild: FakeChild | undefined;
    const sent: Frame[] = [];
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => ({ dir: "/tmp/ocx-agy-idle-bad-cfg", tmp: "/tmp/ocx-agy-idle-bad-cfg/.tmp", remove: async () => {} }),
      reap: async () => {},
      spawn: () => {
        spawns++;
        const child = new FakeChild();
        if (!liveChild) liveChild = child;
        script(undefined, { resume: true })(child, sent);
        return child as unknown as AgyAcpChild;
      },
    });

    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "turn 1" }];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );

    liveChild!.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "config_option_update" } },
    }) + "\n");

    const secondRequest = parsed();
    secondRequest.context.messages = [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "turn 2" },
    ];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    expect(spawns).toBe(2);
    expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
      "initialize", "session/new", "session/prompt", "initialize", "session/resume", "session/prompt",
    ]);
  });

  test("tracks config_option_update during cancel drain so the next live turn re-selects the requested model", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-cancel-cfg-"));
    try {
      let spawns = 0;
      let promptCount = 0;
      let firstPromptId: unknown;
      const sent: Frame[] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => {},
        spawn: () => {
          spawns++;
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              if (promptCount === 1) {
                firstPromptId = frame.id;
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { step: 1 } });
                return true;
              }
              api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reselected" } });
              api.reply(frame.id, { stopReason: "end_turn" });
              return true;
            }
            if (frame.method === "session/cancel") {
              api.batch([
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: [modelOption("gemini-4-argon", OFFERED), thoughtOption("high")] } } },
                { jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled" } },
              ]);
              return true;
            }
          }, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );
      const start = firstEvents.find((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(start).toBeDefined();

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "hi there" },
        { role: "assistant", content: [{ type: "toolCall", id: start!.id, name: "read_fixture", arguments: {} }] },
        { role: "toolResult", toolCallId: start!.id, toolName: "read_fixture", content: "ok", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );
      expect(spawns).toBe(1);
      expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/new", "session/prompt", "session/cancel", "session/set_config_option", "session/prompt",
      ]);
      expect(secondEvents.at(-1)).toEqual({ type: "done" });
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("falls back to cold resume after a malformed config_option_update during cancel drain", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-cancel-bad-cfg-"));
    try {
      let spawns = 0;
      let promptCount = 0;
      let firstPromptId: unknown;
      const sent: Frame[] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => {},
        spawn: () => {
          spawns++;
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              if (promptCount === 1) {
                firstPromptId = frame.id;
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { step: 1 } });
                return true;
              }
              api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cold resumed" } });
              api.reply(frame.id, { stopReason: "end_turn" });
              return true;
            }
            if (frame.method === "session/cancel") {
              api.batch([
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: "bad" } } },
                { jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled" } },
              ]);
              return true;
            }
          }, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );
      const start = firstEvents.find((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(start).toBeDefined();

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "hi there" },
        { role: "assistant", content: [{ type: "toolCall", id: start!.id, name: "read_fixture", arguments: {} }] },
        { role: "toolResult", toolCallId: start!.id, toolName: "read_fixture", content: "ok", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );
      expect(spawns).toBe(2);
      expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/new", "session/prompt", "session/cancel", "initialize", "session/resume", "session/prompt",
      ]);
      expect(secondEvents.at(-1)).toEqual({ type: "done" });
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("drains complete late lines after a cancelled reply so they cannot leak into the next turn", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-late-line-"));
    try {
      let promptCount = 0;
      let firstPromptId: unknown;
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => {},
        spawn: () => {
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              if (promptCount === 1) {
                firstPromptId = frame.id;
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { step: 1 } });
                return true;
              }
              api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "clean answer" } });
              api.reply(frame.id, { stopReason: "end_turn" });
              return true;
            }
            if (frame.method === "session/cancel") {
              api.batch([
                { jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled" } },
                // Complete line arriving in the same chunk AFTER the cancelled prompt reply.
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-late", status: "in_progress", name: call.name, rawInput: { step: 99 } } } },
              ]);
              return true;
            }
          }, { resume: true })(child, []);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );
      const start = firstEvents.find((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(start).toBeDefined();

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "hi there" },
        { role: "assistant", content: [{ type: "toolCall", id: start!.id, name: "read_fixture", arguments: {} }] },
        { role: "toolResult", toolCallId: start!.id, toolName: "read_fixture", content: "ok", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );
      expect(secondEvents.some(e => e.type === "tool_call_start")).toBe(false);
      expect(secondEvents.at(-1)).toEqual({ type: "done" });
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("waits for reap before removing a replaced workspace and retains it when reap rejects", async () => {
    let wsIndex = 0;
    const removedFlags: boolean[] = [];
    let releaseReap!: () => void;
    let rejectNextReap = false;
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => {
        const idx = wsIndex++;
        removedFlags.push(false);
        return { dir: `/tmp/ocx-agy-reap-${idx}`, tmp: `/tmp/ocx-agy-reap-${idx}/.tmp`, remove: async () => { removedFlags[idx] = true; } };
      },
      reap: () => rejectNextReap
        ? Promise.reject(new AgyAcpTreeCleanupError("retained", "darwin"))
        : new Promise<void>(resolve => { releaseReap = resolve; }),
      spawn: () => {
        const child = new FakeChild();
        script(undefined, { resume: true })(child, []);
        return child as unknown as AgyAcpChild;
      },
    });

    const req = parsed();
    req.context.messages = [{ role: "user", content: "same-prompt-replace" }];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(req, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    // Second identical request produces the same end_turn key and replaces entry 0.
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(req, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    expect(removedFlags[0]).toBe(false);
    releaseReap();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(removedFlags[0]).toBe(true);

    // Replacing entry 1 while reap rejects must retain workspace 1.
    rejectNextReap = true;
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(req, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(removedFlags[1]).toBe(false);
  });

  test("falls back to a fresh workspace when claiming a dead live child whose reap rejects", async () => {
    let wsIndex = 0;
    const liveChildren: FakeChild[] = [];
    const cwds: string[] = [];
    const sentPerSpawn: Frame[][] = [];
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => {
        const idx = wsIndex++;
        return { dir: `/tmp/ocx-agy-dead-reap-${idx}`, tmp: `/tmp/ocx-agy-dead-reap-${idx}/.tmp`, remove: async () => {} };
      },
      reap: async () => { throw new AgyAcpTreeCleanupError("still alive", "darwin"); },
      spawn: (_binary, _args, options) => {
        cwds.push(options.cwd);
        const sent: Frame[] = [];
        sentPerSpawn.push(sent);
        const child = new FakeChild();
        liveChildren.push(child);
        script(undefined, { resume: true })(child, sent);
        return child as unknown as AgyAcpChild;
      },
    });

    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "DEAD-REAP-HISTORY" }];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    // Simulate the idle child dying before the next turn claims it.
    liveChildren[0]!.exitCode = 1;
    liveChildren[0]!.emit("close", 1);

    const secondRequest = parsed();
    secondRequest.context.messages = [
      { role: "user", content: "DEAD-REAP-HISTORY" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next" },
    ];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    expect(cwds).toEqual(["/tmp/ocx-agy-dead-reap-0", "/tmp/ocx-agy-dead-reap-1"]);
    const secondMethods = sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method);
    expect(secondMethods).toContain("session/new");
    expect(secondMethods).not.toContain("session/resume");
  });

  test("falls back to session/new when cold session/resume replies without configOptions", async () => {
    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "NO-CONFIG-HISTORY" }];
    await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      api.exit(0);
      return true;
    }, { resume: true }), { parsed: firstRequest });

    const followUp = parsed();
    followUp.context.messages = [
      { role: "user", content: "NO-CONFIG-HISTORY" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "FOLLOW-UP" },
    ];
    const fallback = await run(script((frame, api) => {
      if (frame.method === "session/resume") {
        api.reply(frame.id, { sessionId: frame.params.sessionId });
        return true;
      }
    }, { resume: true }), { parsed: followUp });
    expect(methods(fallback)).toContain("session/resume");
    expect(methods(fallback)).toContain("session/new");
    const promptFrame = fallback.sent.find(f => f.method === "session/prompt");
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("NO-CONFIG-HISTORY");
    expect(terminal(fallback)).toMatchObject([{ type: "done" }]);
  });

  test("reconciles pre-cancel sibling failures, blocks post-reply siblings, and promotes surviving permission sibling", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-sib-reconcile-"));
    try {
      // 9a & 9b: failed/non-permission-cancelled siblings and post-reply siblings are excluded.
      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const filtered = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.batch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { n: 1 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "in_progress", name: call.name, rawInput: { n: 2 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-3", status: "failed", name: call.name, rawInput: { n: 3 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "local-2", status: "cancelled" } } },
          { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-4", status: "in_progress", name: call.name, rawInput: { n: 4 } } } },
        ]);
        return true;
      }), { parsed: firstRequest, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } });
      const filteredDeltas = filtered.events.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(filteredDeltas.map(d => JSON.parse(d.arguments).n)).toEqual([1]);
      expect(terminal(filtered)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);

      // 9c & 9d: permission-captured sibling survives permission cancel and is promoted when pendingTool fails.
      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      const promoted = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.batch([
          { jsonrpc: "2.0", id: 201, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "local-1", name: call.name, rawInput: { n: 1 } } } },
          { jsonrpc: "2.0", id: 202, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "local-2", name: call.name, rawInput: { n: 2 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "local-2", status: "cancelled" } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "local-1", status: "failed" } } },
          { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
        ]);
        return true;
      }), { parsed: secondRequest, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } });
      const promotedDeltas = promoted.events.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(promotedDeltas.map(d => JSON.parse(d.arguments).n)).toEqual([2]);
      expect(terminal(promoted)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  describe("long conversation resume context", () => {
    const longConversation = () => {
      const messages: ReturnType<typeof parsed>["context"]["messages"] = [
        { role: "user", content: "TURN1_INITIAL_REQUEST", timestamp: 0 },
      ];
      for (let i = 0; i < 12; i++) {
        messages.push(
          { role: "assistant", content: [{ type: "toolCall", id: `call_${i}`, name: "exec", arguments: { step: i } }], timestamp: 0 },
          { role: "toolResult", toolCallId: `call_${i}`, toolName: "exec", isError: false, timestamp: 0,
            content: `TOOL_${i}_HEAD\n` + "x".repeat(24_000) + `\nTOOL_${i}_TAIL` },
        );
      }
      messages.push(
        { role: "assistant", content: [{ type: "text", text: "TURN1_FINAL_ANSWER" }], timestamp: 0 },
        { role: "user", content: "LATEST_FOLLOWUP_QUESTION", timestamp: 0 },
        { role: "user", content: "<environment_context><cwd>/repo</cwd></environment_context>", timestamp: 0 },
      );
      return messages;
    };
    const longFollowUp = () => parsed({
      context: {
        systemPrompt: ["be brief"],
        messages: [
          ...longConversation(),
          { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 0 },
          { role: "user", content: "SECOND_FOLLOWUP_QUESTION", timestamp: 0 },
        ],
      },
    });
    const promptText = (sent: Frame[]) => (
      (sent.find(frame => frame.method === "session/prompt")?.params.prompt as Array<{ text?: string }> | undefined) ?? []
    ).map(block => block.text ?? "").join("");
    const seedLongConversation = async () => {
      const first = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return false;
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
        api.reply(frame.id, { stopReason: "end_turn" });
        api.exit(0);
        return true;
      }, { resume: true }), { parsed: parsed({ context: { systemPrompt: ["be brief"], messages: longConversation() } }) });
      expect(terminal(first)).toMatchObject([{ type: "done" }]);
      return first;
    };

    test("clipping and reconnect preserve the latest user and priority context", async () => {
      const fresh = await run(script(undefined, { resume: true }), { parsed: parsed({ context: { systemPrompt: ["be brief"], messages: longConversation() } }) });
      const clipped = promptText(fresh.sent);
      expect(clipped.startsWith(ACP_TRUNCATION_NOTICE)).toBe(true);
      expect(Buffer.byteLength(clipped, "utf8")).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
      expect(clipped).toContain("LATEST_FOLLOWUP_QUESTION");
      expect(clipped).toContain("TURN1_FINAL_ANSWER");
      expect(clipped).toContain("TOOL_11_HEAD");
      expect(clipped).toContain("TOOL_11_TAIL");
      expect(clipped).toContain("<cwd>/repo</cwd>");

      const reconnected = await run(script(undefined, { resume: true }), {
        parsed: { ...longFollowUp(), _acpResumeOwner: { key: "reconnected-long-conversation", signal: new AbortController().signal } },
      });
      expect(methods(reconnected)).toContain("session/new");
      expect(methods(reconnected)).not.toContain("session/resume");
      const replay = promptText(reconnected.sent);
      expect(replay.startsWith(ACP_TRUNCATION_NOTICE)).toBe(true);
      expect(Buffer.byteLength(replay, "utf8")).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
      expect(replay).toContain("SECOND_FOLLOWUP_QUESTION");
      expect(replay).toContain("LATEST_FOLLOWUP_QUESTION");
      expect(replay).toContain("TOOL_11_HEAD");
      expect(replay).toContain("TOOL_11_TAIL");
    });

    test("matching cold session/resume sends only the new follow-up", async () => {
      const first = await seedLongConversation();
      expect(promptText(first.sent)).toContain("TOOL_11_HEAD");
      const resumed = await run(script(undefined, { resume: true }), { parsed: longFollowUp() });
      expect(methods(resumed)).toEqual(["initialize", "session/resume", "session/prompt"]);
      const delta = promptText(resumed.sent);
      expect(delta).toContain("SECOND_FOLLOWUP_QUESTION");
      expect(delta).not.toContain("TURN1_FINAL_ANSWER");
      expect(delta).not.toContain("TOOL_11_HEAD");
      expect(terminal(resumed)).toMatchObject([{ type: "done" }]);
    });

    test("cold session/resume naming a different session falls back to full replay with long context", async () => {
      await seedLongConversation();
      const fallback = await run(script((frame, api, state) => {
        if (frame.method !== "session/resume") return false;
        api.reply(frame.id, { sessionId: "different-session", configOptions: state.config });
        return true;
      }, { resume: true }), { parsed: longFollowUp() });
      expect(methods(fallback)).toEqual(["initialize", "session/resume", "session/new", "session/prompt"]);
      const replay = promptText(fallback.sent);
      expect(replay.startsWith(ACP_TRUNCATION_NOTICE)).toBe(true);
      expect(Buffer.byteLength(replay, "utf8")).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
      expect(replay).toContain("SECOND_FOLLOWUP_QUESTION");
      expect(replay).toContain("LATEST_FOLLOWUP_QUESTION");
      expect(replay).toContain("TURN1_FINAL_ANSWER");
      expect(replay).toContain("TOOL_11_HEAD");
      expect(replay).toContain("TOOL_11_TAIL");
      expect(terminal(fallback)).toMatchObject([{ type: "done" }]);
    });

    test.each([
      ["empty config options", []],
      ["options without a model selector", [
        { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }] },
      ]],
      ["a model selector with an unresolved current value", [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "removed-model",
          options: [{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }] },
      ]],
    ] as const)("cold session/resume with %s falls back to full replay with long context", async (_label, configOptions) => {
      await seedLongConversation();
      const fallback = await run(script((frame, api) => {
        if (frame.method !== "session/resume") return false;
        api.reply(frame.id, { sessionId: frame.params.sessionId, configOptions });
        return true;
      }, { resume: true }), { parsed: longFollowUp() });
      expect(methods(fallback)).toEqual(["initialize", "session/resume", "session/new", "session/prompt"]);
      const replay = promptText(fallback.sent);
      expect(replay.startsWith(ACP_TRUNCATION_NOTICE)).toBe(true);
      expect(Buffer.byteLength(replay, "utf8")).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
      expect(replay).toContain("SECOND_FOLLOWUP_QUESTION");
      expect(replay).toContain("TURN1_FINAL_ANSWER");
      expect(replay).toContain("TOOL_11_HEAD");
      expect(terminal(fallback)).toMatchObject([{ type: "done" }]);
    });

    test("ignores stale config updates from a rejected resume while full replay starts", async () => {
      await seedLongConversation();
      const fallback = await run(script((frame, api) => {
        if (frame.method !== "session/resume") return false;
        api.reply(frame.id, {
          sessionId: frame.params.sessionId,
          configOptions: [
            { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }] },
          ],
        });
        api.notify({ sessionUpdate: "config_option_update", configOptions: "malformed" }, frame.params.sessionId);
        return true;
      }, { resume: true }), { parsed: longFollowUp() });
      expect(methods(fallback)).toEqual(["initialize", "session/resume", "session/new", "session/prompt"]);
      expect(terminal(fallback)).toMatchObject([{ type: "done" }]);
      expect(promptText(fallback.sent)).toContain("SECOND_FOLLOWUP_QUESTION");
    });
  });
});
