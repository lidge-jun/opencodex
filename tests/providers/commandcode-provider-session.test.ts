import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAnthropicAdapter } from "../../src/adapters/anthropic";
import { buildAnthropicMessagesPassthroughRequest } from "../../src/adapters/anthropic/passthrough";
import { buildOpenAIChatPassthroughRequest, createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { openAIChatTransport } from "../../src/adapters/openai-chat/wire";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses";
import { buildResponsesTransport } from "../../src/adapters/openai-responses/transport";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import {
  applyCommandCodeProviderSessionHeader,
  claudeMetadataCacheKey,
  COMMAND_CODE_SESSION_ID_HEADER,
  isCommandCodeProviderApiUrl,
  isCommandCodeProviderTarget,
  resolveCommandCodeProviderSessionId,
} from "../../src/providers/command-code-session";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleEmbeddingsRoute } from "../../src/server/embeddings";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import { handleResponses } from "../../src/server/responses/core";
import { runProviderCompletionTest } from "../../src/server/management/provider-completion-test";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { chat, fixture as completionFixture, frame } from "../helpers/provider-completion-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const originalFetch = globalThis.fetch;
const originalOpenCodexHome = process.env.OPENCODEX_HOME;

let testDir = "";
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-commandcode-session-"));
  process.env.OPENCODEX_HOME = testDir;
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  if (originalOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalOpenCodexHome;
  removeTreeWithRetry(testDir);
});

function commandcodeProvider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    authMode: "key",
    apiKey: "cmd-test-key",
    allowPrivateNetwork: true,
    ...overrides,
  };
}

function commandcodeConfig(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "commandcode",
    providers: {
      commandcode: commandcodeProvider(overrides),
    },
  };
}

function anthropicSseResponse(model: string): Response {
  const events = [
    frame({
      type: "message_start",
      message: { id: "msg_cmd_sse", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 4, output_tokens: 0 } },
    }, "message_start"),
    frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start"),
    frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }, "content_block_delta"),
    frame({ type: "content_block_stop", index: 0 }, "content_block_stop"),
    frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }, "message_delta"),
    frame({ type: "message_stop" }, "message_stop"),
  ].join("");
  return new Response(events, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function baseParsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "deepseek/deepseek-v4-flash",
    context: {
      messages: [{ role: "user", content: "hi", timestamp: 0 }],
    },
    stream: true,
    options: {},
    ...overrides,
  };
}

describe("#9845 Command Code Provider API CommandCode-Session-Id", () => {
  test("matches only canonical HTTPS Command Code Provider API inference URLs", () => {
    for (const allowed of [
      "https://api.commandcode.ai/provider/v1",
      "https://API.COMMANDCODE.AI/provider/v1/",
      "https://api.commandcode.ai:443/provider/v1/chat/completions",
      "https://api.commandcode.ai/provider/v1/messages",
      "https://api.commandcode.ai/provider/v1/responses",
    ]) {
      expect(isCommandCodeProviderApiUrl(allowed)).toBe(true);
    }

    for (const rejected of [
      undefined,
      "",
      "http://api.commandcode.ai/provider/v1/chat/completions",
      "https://api.commandcode.ai:8443/provider/v1/chat/completions",
      "https://api.commandcode.ai.evil.test/provider/v1/chat/completions",
      "https://gateway.example.test/provider/v1/chat/completions",
      "https://api.commandcode.ai/v1/generate",
      "https://api.commandcode.ai/provider/v10/chat/completions",
      "https://api.commandcode.ai/provider/v1/systemone",
      "https://api.commandcode.ai/provider/v1/images/generations",
      "https://api.commandcode.ai/provider/v1/models",
    ]) {
      expect(isCommandCodeProviderApiUrl(rejected)).toBe(false);
    }

    expect(isCommandCodeProviderTarget({ baseUrl: "https://api.commandcode.ai/provider/v1" })).toBe(true);
    expect(isCommandCodeProviderTarget({
      baseUrl: "https://api.commandcode.ai",
      chatCompletionsPath: "/provider/v1/chat/completions",
    })).toBe(true);
    expect(isCommandCodeProviderTarget({
      baseUrl: "https://api.commandcode.ai",
      responsesPath: "/provider/v1/responses",
    })).toBe(true);
    expect(isCommandCodeProviderTarget({ baseUrl: "https://api.commandcode.ai" })).toBe(false);
    expect(isCommandCodeProviderTarget({ baseUrl: "https://api.commandcode.ai/provider/v1/systemone" })).toBe(false);
    expect(isCommandCodeProviderTarget({ baseUrl: "http://api.commandcode.ai/provider/v1" })).toBe(false);
  });

  test("derives stable, opaque, principal-scoped UUIDs and never collapses shared cohorts", () => {
    const rawSession = "11111111-2222-4333-8444-555555555555";
    const fromAffinity = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "x-session-affinity": `  ${rawSession}  ` }),
    });
    const fromAffinityAgain = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "x-session-affinity": rawSession }),
    });
    const differentConversation = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "x-session-affinity": "22222222-2222-4333-8444-555555555555" }),
    });

    expect(fromAffinity).toMatch(UUID_V4);
    expect(fromAffinity).toBe(fromAffinityAgain);
    expect(fromAffinity).not.toBe(differentConversation);
    expect(fromAffinity).not.toContain(rawSession);

    // Parallel subagents sharing a parent thread stay distinct through _codexOwnThreadId.
    const childA = resolveCommandCodeProviderSessionId({
      parsed: baseParsed({ _clientThreadId: "parent-1", _codexOwnThreadId: "child-a" }),
    });
    const childB = resolveCommandCodeProviderSessionId({
      parsed: baseParsed({ _clientThreadId: "parent-1", _codexOwnThreadId: "child-b" }),
    });
    expect(childA).toMatch(UUID_V4);
    expect(childB).toMatch(UUID_V4);
    expect(childA).not.toBe(childB);

    // Authenticated callers with distinct principals never collide on the same header value.
    const tenantA = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "x-session-affinity": "shared-name" }),
      clientPrincipalId: "principal-a",
    });
    const tenantB = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "x-session-affinity": "shared-name" }),
      clientPrincipalId: "principal-b",
    });
    expect(tenantA).not.toBe(tenantB);

    // Non-shared metadata promptCacheKey is stable; shared/unclassified cohorts mint fresh UUIDs.
    const metadataKey = baseParsed({
      _promptCacheKeyIsSharedCohort: false,
      options: { promptCacheKey: "per-session-cache-key" },
    });
    expect(resolveCommandCodeProviderSessionId({ parsed: metadataKey }))
      .toBe(resolveCommandCodeProviderSessionId({ parsed: metadataKey }));

    const sharedCohort = baseParsed({
      _promptCacheKeyIsSharedCohort: true,
      options: { promptCacheKey: "shared-system-cohort" },
    });
    expect(resolveCommandCodeProviderSessionId({ parsed: sharedCohort }))
      .not.toBe(resolveCommandCodeProviderSessionId({ parsed: sharedCohort }));

    const unclassified = baseParsed({
      options: { promptCacheKey: "unclassified-cache-key" },
    });
    expect(resolveCommandCodeProviderSessionId({ parsed: unclassified }))
      .not.toBe(resolveCommandCodeProviderSessionId({ parsed: unclassified }));

    // Blank headers fall through cleanly; identity-less calls mint fresh UUIDs.
    const fellThrough = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ session_id: "   ", "x-session-affinity": rawSession }),
    });
    expect(fellThrough).toBe(fromAffinity);

    // Documented Command Code agent fallback headers also derive stable per-conversation UUIDs.
    const fromAgentHeader = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "agent-session-id": "agent-conv-1" }),
    });
    const fromDeepseekHeader = resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "x-deepseek-harness-session-id": "ds-harness-1" }),
    });
    expect(fromAgentHeader).toMatch(UUID_V4);
    expect(fromAgentHeader).toBe(resolveCommandCodeProviderSessionId({
      incomingHeaders: new Headers({ "agent-session-id": "agent-conv-1" }),
    }));
    expect(fromDeepseekHeader).toMatch(UUID_V4);
    expect(fromDeepseekHeader).not.toBe(fromAgentHeader);

    const anonymousA = resolveCommandCodeProviderSessionId({});
    const anonymousB = resolveCommandCodeProviderSessionId({});
    expect(anonymousA).toMatch(UUID_V4);
    expect(anonymousB).toMatch(UUID_V4);
    expect(anonymousA).not.toBe(anonymousB);
  });

  test("preserves explicit operator CommandCode-Session-Id (any casing) and replaces blank ones", () => {
    const explicit: Record<string, string> = { "commandcode-session-id": "operator-pinned-id" };
    applyCommandCodeProviderSessionHeader(
      explicit,
      "https://api.commandcode.ai/provider/v1/chat/completions",
      { incomingHeaders: new Headers({ session_id: "caller-session" }) },
    );
    expect(explicit).toEqual({ "commandcode-session-id": "operator-pinned-id" });

    const blank: Record<string, string> = { "commandcode-session-id": "   " };
    applyCommandCodeProviderSessionHeader(
      blank,
      "https://api.commandcode.ai/provider/v1/chat/completions",
      { incomingHeaders: new Headers({ session_id: "caller-session" }) },
    );
    expect(Object.keys(blank)).toEqual([COMMAND_CODE_SESSION_ID_HEADER]);
    expect(blank[COMMAND_CODE_SESSION_ID_HEADER]).toMatch(UUID_V4);

    const duplicateCasing: Record<string, string> = {
      "CommandCode-Session-Id": "operator-pinned-id",
      "commandcode-session-id": "   ",
    };
    applyCommandCodeProviderSessionHeader(
      duplicateCasing,
      "https://api.commandcode.ai/provider/v1/chat/completions",
      { incomingHeaders: new Headers({ session_id: "caller-session" }) },
    );
    expect(duplicateCasing).toEqual({ "CommandCode-Session-Id": "operator-pinned-id" });

    const nonCommandCode: Record<string, string> = {};
    applyCommandCodeProviderSessionHeader(
      nonCommandCode,
      "https://api.openai.com/v1/chat/completions",
      { incomingHeaders: new Headers({ session_id: "caller-session" }) },
    );
    expect(nonCommandCode).toEqual({});
  });

  test("emits stable CommandCode-Session-Id across openai-chat, anthropic, and openai-responses wires only for Command Code", async () => {
    const headers = new Headers({
      session_id: "11111111-2222-4333-8444-555555555555",
      "x-session-affinity": "11111111-2222-4333-8444-555555555555",
    });

    // 1. Translated openai-chat
    const chatAdapter = createOpenAIChatAdapter(commandcodeProvider());
    const chat1 = await chatAdapter.buildRequest(baseParsed(), { headers });
    const chat2 = await chatAdapter.buildRequest(baseParsed(), { headers });
    expect(chat1.headers[COMMAND_CODE_SESSION_ID_HEADER]).toMatch(UUID_V4);
    expect(chat1.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBe(chat2.headers[COMMAND_CODE_SESSION_ID_HEADER]);

    // 2. Native openai-chat passthrough
    const nativeChat = buildOpenAIChatPassthroughRequest(
      commandcodeProvider(),
      { messages: [{ role: "user", content: "hi" }] },
      "deepseek/deepseek-v4-flash",
      true,
      undefined,
      undefined,
      "commandcode",
      undefined,
      undefined,
      undefined,
      headers,
    );
    expect(nativeChat.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBe(chat1.headers[COMMAND_CODE_SESSION_ID_HEADER]);

    // 3. Translated anthropic (/provider/v1/messages)
    const anthropicProvider = commandcodeProvider({ adapter: "anthropic" });
    const anthAdapter = createAnthropicAdapter(anthropicProvider);
    const anth1 = await anthAdapter.buildRequest(baseParsed({ modelId: "claude-opus-5-5" }), { headers });
    expect(anth1.url).toBe("https://api.commandcode.ai/provider/v1/messages");
    expect(anth1.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBe(chat1.headers[COMMAND_CODE_SESSION_ID_HEADER]);

    // 4. Native anthropic passthrough
    const nativeAnth = buildAnthropicMessagesPassthroughRequest(
      anthropicProvider,
      "claude-opus-5-5",
      { model: "claude-opus-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
      undefined,
      { incomingHeaders: headers },
    );
    expect(nativeAnth.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBe(chat1.headers[COMMAND_CODE_SESSION_ID_HEADER]);

    // 5. OpenAI Responses transport & adapter (/provider/v1/responses)
    const responsesProvider = commandcodeProvider({ adapter: "openai-responses" });
    const respTransport = buildResponsesTransport(responsesProvider, { headers });
    expect(respTransport.url).toBe("https://api.commandcode.ai/provider/v1/responses");
    expect(respTransport.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBe(chat1.headers[COMMAND_CODE_SESSION_ID_HEADER]);
    const respAdapter = createResponsesPassthroughAdapter(responsesProvider);
    const respReq = await respAdapter.buildRequest(baseParsed({
      modelId: "gpt-5.6-luna",
      _rawBody: { model: "gpt-5.6-luna", input: "hi", stream: false },
    }), {
      headers,
      translatorBudget: createTranslatorBudget(),
    });
    respReq.releaseBodyObservation?.();
    expect(respReq.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBe(chat1.headers[COMMAND_CODE_SESSION_ID_HEADER]);

    // 6. Non-CommandCode destinations receive no CommandCode-Session-Id header on any wire
    const otherChat = await createOpenAIChatAdapter(commandcodeProvider({ baseUrl: "https://api.openai.com/v1" }))
      .buildRequest(baseParsed(), { headers });
    const otherAnth = await createAnthropicAdapter(commandcodeProvider({ adapter: "anthropic", baseUrl: "https://api.anthropic.com/v1" }))
      .buildRequest(baseParsed({ modelId: "claude-sonnet-4-5" }), { headers });
    const otherResp = buildResponsesTransport(
      commandcodeProvider({ adapter: "openai-responses", baseUrl: "https://api.openai.com/v1" }),
      { headers },
    );
    expect(otherChat.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBeUndefined();
    expect(otherAnth.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBeUndefined();
    expect(otherResp.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBeUndefined();
  });

  test("end-to-end /v1/chat/completions forwards stable CommandCode-Session-Id on native Chat and translated Claude routes", async () => {
    const captured: Array<{ url: string; sessionId: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const hdrs = new Headers(init?.headers);
      captured.push({ url, sessionId: hdrs.get(COMMAND_CODE_SESSION_ID_HEADER) });
      if (url.endsWith("/messages")) {
        const parsedBody = JSON.parse(String(init?.body)) as { stream?: boolean; model?: string };
        if (parsedBody.stream === true) return anthropicSseResponse(parsedBody.model ?? "claude-opus-5-5");
        return Response.json({
          id: "msg_cmd_1",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 4, output_tokens: 2 },
        });
      }
      return Response.json({
        id: "chatcmpl_cmd_1",
        object: "chat.completion",
        created: 0,
        model: "deepseek/deepseek-v4-flash",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
    }) as typeof fetch;

    const cfg = commandcodeConfig();
    const sendChat = async (model: string, extraHeaders: Record<string, string>) => {
      const req = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", ...extraHeaders },
        body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      const res = await handleChatCompletions(req, cfg, { model: "", provider: "" });
      expect(res.status).toBe(200);
      await res.text();
    };

    // Exact Pi reproduction from #9845 on native Chat passthrough.
    await sendChat("commandcode/deepseek/deepseek-v4-flash", {
      session_id: "11111111-2222-4333-8444-555555555555",
      "x-session-affinity": "11111111-2222-4333-8444-555555555555",
      "x-client-request-id": "req-1",
    });
    await sendChat("commandcode/deepseek/deepseek-v4-flash", {
      session_id: "11111111-2222-4333-8444-555555555555",
      "x-session-affinity": "11111111-2222-4333-8444-555555555555",
      "x-client-request-id": "req-2",
    });
    // Distinct conversation on x-session-affinity alone.
    await sendChat("commandcode/deepseek/deepseek-v4-flash", {
      "x-session-affinity": "22222222-2222-4333-8444-555555555555",
    });
    // Translated Chat -> Anthropic wire-pinned claude-* route carrying only x-session-affinity.
    await sendChat("commandcode/claude-opus-5-5", {
      "x-session-affinity": "22222222-2222-4333-8444-555555555555",
    });

    expect(captured).toHaveLength(4);
    expect(captured[0]!.url).toBe("https://api.commandcode.ai/provider/v1/chat/completions");
    expect(captured[0]!.sessionId).toMatch(UUID_V4);
    expect(captured[0]!.sessionId).toBe(captured[1]!.sessionId);
    expect(captured[2]!.sessionId).toMatch(UUID_V4);
    expect(captured[2]!.sessionId).not.toBe(captured[0]!.sessionId);
    expect(captured[3]!.url).toBe("https://api.commandcode.ai/provider/v1/messages");
    expect(captured[3]!.sessionId).toBe(captured[2]!.sessionId);
  });

  test("end-to-end /v1/messages forwards stable CommandCode-Session-Id on bridged and native Anthropic lanes", async () => {
    const captured: Array<{ url: string; sessionId: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        sessionId: new Headers(init?.headers).get(COMMAND_CODE_SESSION_ID_HEADER),
      });
      const parsedBody = JSON.parse(String(init?.body)) as { stream?: boolean; model?: string };
      if (parsedBody.stream === true) return anthropicSseResponse(parsedBody.model ?? "claude-opus-5-5");
      return Response.json({
        id: "msg_cmd_native",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 4, output_tokens: 2 },
      });
    }) as typeof fetch;

    const cfg: OcxConfig = {
      port: 10100,
      defaultProvider: "commandcode",
      providers: {
        commandcode: commandcodeProvider(),
        "commandcode-native": commandcodeProvider({ adapter: "anthropic" }),
      },
    };
    const sendMessages = async (model: string, turn: number) => {
      const req = new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-claude-code-session-id": "claude-session-9845",
        },
        body: JSON.stringify({
          model,
          max_tokens: 32,
          stream: false,
          messages: [{ role: "user", content: `turn ${turn}` }],
        }),
      });
      const res = await handleClaudeMessages(req, cfg, { model: "", provider: "" });
      expect(res.status).toBe(200);
      await res.text();
    };

    // Bridged /v1/messages -> wire-pinned commandcode/claude-opus-5-5 (2 turns) + native anthropic lane (1 turn).
    await sendMessages("commandcode/claude-opus-5-5", 0);
    await sendMessages("commandcode/claude-opus-5-5", 1);
    await sendMessages("commandcode-native/claude-opus-5-5", 2);

    expect(captured).toHaveLength(3);
    expect(captured[0]!.url).toBe("https://api.commandcode.ai/provider/v1/messages");
    expect(captured[0]!.sessionId).toMatch(UUID_V4);
    expect(captured[1]!.sessionId).toBe(captured[0]!.sessionId);
    expect(captured[2]!.url).toBe("https://api.commandcode.ai/provider/v1/messages");
    expect(captured[2]!.sessionId).toBe(captured[0]!.sessionId);
  });

  test("end-to-end /v1/responses preserves non-FORWARD_HEADERS session affinity for Command Code without leaking to other providers", async () => {
    const captured: Array<{ url: string; sessionId: string | null; rawAffinity: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const hdrs = new Headers(init?.headers);
      captured.push({
        url,
        sessionId: hdrs.get(COMMAND_CODE_SESSION_ID_HEADER),
        rawAffinity: hdrs.get("x-session-affinity") ?? hdrs.get("agent-session-id"),
      });
      if (url.endsWith("/responses")) {
        return Response.json({
          id: "resp_cmd_1",
          object: "response",
          status: "completed",
          model: "gpt-5.6-luna",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        });
      }
      return Response.json({
        id: "chatcmpl_cmd_resp",
        object: "chat.completion",
        created: 0,
        model: "deepseek/deepseek-v4-flash",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
    }) as typeof fetch;

    const cfg: OcxConfig = {
      port: 10100,
      defaultProvider: "commandcode",
      providers: {
        commandcode: commandcodeProvider(),
        "commandcode-responses": commandcodeProvider({ adapter: "openai-responses" }),
        other: commandcodeProvider({ baseUrl: "https://api.openai.com/v1" }),
      },
    };

    const sendResponses = async (model: string, extraHeaders: Record<string, string>) => {
      const req = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", ...extraHeaders },
        body: JSON.stringify({ model, stream: false, store: false, input: "hi" }),
      });
      const res = await handleResponses(req, cfg, { model: "", provider: "" });
      expect(res.status).toBe(200);
      await res.text();
    };

    await sendResponses("commandcode/deepseek/deepseek-v4-flash", { "agent-session-id": "agent-9845" });
    await sendResponses("commandcode-responses/gpt-5.6-luna", { "agent-session-id": "agent-9845" });
    await sendResponses("other/gpt-4o-mini", { "agent-session-id": "agent-9845", "x-session-affinity": "aff-9845" });

    expect(captured).toHaveLength(3);
    expect(captured[0]!.url).toBe("https://api.commandcode.ai/provider/v1/chat/completions");
    expect(captured[0]!.sessionId).toMatch(UUID_V4);
    expect(captured[0]!.rawAffinity).toBeNull();
    expect(captured[1]!.url).toBe("https://api.commandcode.ai/provider/v1/responses");
    expect(captured[1]!.sessionId).toBe(captured[0]!.sessionId);
    expect(captured[1]!.rawAffinity).toBeNull();
    expect(captured[2]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(captured[2]!.sessionId).toBeNull();
    expect(captured[2]!.rawAffinity).toBeNull();
  });

  test("ocx provider completion probe sends CommandCode-Session-Id and preserves authority fingerprint", async () => {
    for (const wire of ["openai-chat", "openai-responses"] as const) {
      const payload = wire === "openai-chat"
        ? chat("deepseek/deepseek-v4-flash")
        : frame({ type: "response.output_text.delta", delta: "OK" }) + frame({ type: "response.completed" });
      const f = completionFixture(
        { adapter: wire, baseUrl: "https://api.commandcode.ai/provider/v1" },
        () => new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } }),
      );
      f.config.providers.commandcode = f.row;

      const res = await runProviderCompletionTest({
        config: f.config,
        name: "commandcode",
        model: wire === "openai-chat" ? "deepseek/deepseek-v4-flash" : "gpt-5.6-luna",
      });
      expect(res).toMatchObject({ applicable: true, ok: true, error: null, wire });
      expect(f.calls).toHaveLength(1);
      expect(new Headers(f.calls[0]?.init?.headers).get(COMMAND_CODE_SESSION_ID_HEADER)).toMatch(UUID_V4);

      f.row.headers = { [COMMAND_CODE_SESSION_ID_HEADER]: "operator-probe-session" };
      const pinned = await runProviderCompletionTest({
        config: f.config,
        name: "commandcode",
        model: wire === "openai-chat" ? "deepseek/deepseek-v4-flash" : "gpt-5.6-luna",
      });
      expect(pinned).toMatchObject({ applicable: true, ok: true, error: null, wire });
      expect(new Headers(f.calls[1]?.init?.headers).get(COMMAND_CODE_SESSION_ID_HEADER)).toBe("operator-probe-session");
    }
  });

  test("admitted /v1/responses does not collapse headerless conversations on an unclassified prompt_cache_key", async () => {
    const captured: Array<string | null> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(new Headers(init?.headers).get(COMMAND_CODE_SESSION_ID_HEADER));
      return Response.json({
        id: "resp_cmd_cache",
        object: "response",
        status: "completed",
        model: "gpt-5.6-luna",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      });
    }) as typeof fetch;

    const cfg: OcxConfig = {
      port: 10100,
      defaultProvider: "commandcode-responses",
      providers: {
        "commandcode-responses": commandcodeProvider({ adapter: "openai-responses" }),
      },
      combos: {
        "cc-combo": {
          strategy: "fallback",
          targets: [{ provider: "commandcode-responses", model: "gpt-5.6-luna" }],
        },
      },
    };
    const admission = { kind: "loopback" as const, source: "loopback" as const };
    const send = async (input: string, extraHeaders: Record<string, string> = {}, model = "commandcode-responses/gpt-5.6-luna") => {
      const req = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", ...extraHeaders },
        body: JSON.stringify({
          model,
          stream: false,
          store: false,
          prompt_cache_key: "shared-prefix",
          input,
        }),
      });
      const res = await handleResponses(req, cfg, { model: "", provider: "" }, { admission });
      expect(res.status).toBe(200);
      await res.text();
    };

    // Two distinct headerless turns carrying the same unclassified prompt_cache_key must NOT share an ID.
    await send("conversation one");
    await send("conversation two");
    // Combo children inherit the promoted prompt-cache provenance marker and must not collapse either.
    await send("combo conversation one", {}, "combo/cc-combo");
    await send("combo conversation two", {}, "combo/cc-combo");
    // Explicit session_id or x-session-affinity alongside prompt_cache_key stays stable.
    await send("conversation three turn 1", { "x-session-affinity": "aff-9845" });
    await send("conversation three turn 2", { "x-session-affinity": "aff-9845" });
    await send("conversation four turn 1", { session_id: "real-session-9845" });
    await send("conversation four turn 2", { session_id: "real-session-9845" });

    expect(captured).toHaveLength(8);
    expect(captured[0]).toMatch(UUID_V4);
    expect(captured[1]).toMatch(UUID_V4);
    expect(captured[0]).not.toBe(captured[1]);
    expect(captured[2]).toMatch(UUID_V4);
    expect(captured[3]).toMatch(UUID_V4);
    expect(captured[2]).not.toBe(captured[3]);
    expect(captured[4]).toMatch(UUID_V4);
    expect(captured[4]).toBe(captured[5]);
    expect(captured[6]).toMatch(UUID_V4);
    expect(captured[6]).toBe(captured[7]);
    expect(captured[6]).not.toBe(captured[4]);
  });

  test("native and bridged /v1/messages align on metadata.user_id alone and with x-claude-code-session-id", async () => {
    const captured: Array<string | null> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(new Headers(init?.headers).get(COMMAND_CODE_SESSION_ID_HEADER));
      const parsedBody = JSON.parse(String(init?.body)) as { stream?: boolean; model?: string };
      if (parsedBody.stream === true) return anthropicSseResponse(parsedBody.model ?? "claude-opus-5-5");
      return Response.json({
        id: "msg_cmd_parity",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 4, output_tokens: 2 },
      });
    }) as typeof fetch;

    const cfg: OcxConfig = {
      port: 10100,
      defaultProvider: "commandcode",
      providers: {
        commandcode: commandcodeProvider(),
        "commandcode-native": commandcodeProvider({ adapter: "anthropic" }),
      },
    };
    const jsonUserTurn1 = JSON.stringify({ session_id: "sess-meta-9845", account_uuid: "11111111-2222-4333-8444-555555555555", tk: "turn-1" });
    const jsonUserTurn2 = JSON.stringify({ session_id: "sess-meta-9845", account_uuid: "11111111-2222-4333-8444-555555555555", tk: "turn-2" });
    expect(claudeMetadataCacheKey({ user_id: jsonUserTurn1 })).toBe(claudeMetadataCacheKey({ user_id: jsonUserTurn2 }));

    const sendMessages = async (model: string, userId: string, extraHeaders: Record<string, string> = {}) => {
      const req = new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...extraHeaders },
        body: JSON.stringify({
          model,
          max_tokens: 32,
          stream: false,
          metadata: { user_id: userId },
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      const res = await handleClaudeMessages(req, cfg, { model: "", provider: "" });
      expect(res.status).toBe(200);
      await res.text();
    };

    // Metadata-only parity across bridged and native lanes (including rotating per-turn `tk`).
    await sendMessages("commandcode/claude-opus-5-5", jsonUserTurn1);
    await sendMessages("commandcode-native/claude-opus-5-5", jsonUserTurn2);
    // Combined metadata.user_id + x-claude-code-session-id parity across bridged and native lanes.
    await sendMessages("commandcode/claude-opus-5-5", jsonUserTurn1, { "x-claude-code-session-id": "claude-hdr-9845" });
    await sendMessages("commandcode-native/claude-opus-5-5", jsonUserTurn2, { "x-claude-code-session-id": "claude-hdr-9845" });
    // Blank metadata.user_id must mint fresh random UUIDs on both bridged and native lanes.
    await sendMessages("commandcode/claude-opus-5-5", "");
    await sendMessages("commandcode/claude-opus-5-5", "   ");
    await sendMessages("commandcode-native/claude-opus-5-5", "   ");

    expect(captured).toHaveLength(7);
    expect(captured[0]).toMatch(UUID_V4);
    expect(captured[0]).toBe(captured[1]);
    expect(captured[2]).toMatch(UUID_V4);
    expect(captured[2]).toBe(captured[3]);
    expect(captured[2]).not.toBe(captured[0]);
    expect(captured[4]).toMatch(UUID_V4);
    expect(captured[5]).toMatch(UUID_V4);
    expect(captured[6]).toMatch(UUID_V4);
    expect(captured[4]).not.toBe(captured[5]);
    expect(captured[5]).not.toBe(captured[6]);
  });

  test("native /v1/responses/compact scopes CommandCode-Session-Id to the admitted caller principal", async () => {
    const captured: Array<{ url: string; sessionId: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        sessionId: new Headers(init?.headers).get(COMMAND_CODE_SESSION_ID_HEADER),
      });
      return Response.json({
        id: "cmp_resp_1",
        object: "response.compaction",
        created_at: 0,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "summary" }] }],
      });
    }) as typeof fetch;

    const cfg: OcxConfig = {
      port: 10100,
      defaultProvider: "commandcode-compact",
      apiKeys: [
        { id: "tenant-a", key: "ocx-tenant-a-secret", label: "Tenant A", createdAt: 0 },
        { id: "tenant-b", key: "ocx-tenant-b-secret", label: "Tenant B", createdAt: 0 },
      ],
      providers: {
        "commandcode-compact": commandcodeProvider({
          adapter: "openai-responses",
          supportsNativeCompactEndpoint: true,
        }),
      },
    };
    const sendCompact = async (apiKey: string) => {
      const req = new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opencodex-api-key": apiKey,
          "x-session-affinity": "shared-compact-hint",
        },
        body: JSON.stringify({
          model: "commandcode-compact/gpt-5.6-luna",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "summarize" }] }],
        }),
      });
      const res = await handleResponsesCompact(
        req,
        cfg,
        { model: "", provider: "" },
        undefined,
        { kind: "loopback", source: "loopback" },
      );
      expect(res.status).toBe(200);
      await res.text();
    };

    await sendCompact("ocx-tenant-a-secret");
    await sendCompact("ocx-tenant-b-secret");
    await sendCompact("ocx-tenant-a-secret");

    expect(captured).toHaveLength(3);
    expect(captured[0]!.url).toBe("https://api.commandcode.ai/provider/v1/responses/compact");
    expect(captured[0]!.sessionId).toMatch(UUID_V4);
    expect(captured[1]!.sessionId).toMatch(UUID_V4);
    expect(captured[0]!.sessionId).not.toBe(captured[1]!.sessionId);
    expect(captured[2]!.sessionId).toBe(captured[0]!.sessionId);
  });

  test("embeddings transport skips chat-only CommandCode-Session-Id generation", async () => {
    const directTransport = openAIChatTransport(commandcodeProvider(), false);
    expect(directTransport.headers[COMMAND_CODE_SESSION_ID_HEADER]).toBeUndefined();

    const captured: Array<{ url: string; sessionId: string | null }> = [];
    const cfg: OcxConfig = {
      port: 10100,
      hostname: "127.0.0.1",
      defaultProvider: "commandcode",
      providers: {
        commandcode: {
          ...commandcodeProvider({ embeddingModels: ["text-embedding-3-small"] }),
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            captured.push({
              url: String(input),
              sessionId: new Headers(init?.headers).get(COMMAND_CODE_SESSION_ID_HEADER),
            });
            return Response.json({
              object: "list",
              model: "text-embedding-3-small",
              data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
              usage: { prompt_tokens: 2, total_tokens: 2 },
            });
          }) as typeof fetch,
        } as OcxProviderConfig,
      },
    };
    const res = await handleEmbeddingsRoute({
      req: new Request("http://127.0.0.1/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-affinity": "emb-hint" },
        body: JSON.stringify({ model: "commandcode/text-embedding-3-small", input: "hello" }),
      }),
      config: cfg,
      policy: cfg,
      requestServer: undefined,
      drainingResponse: () => new Response("draining", { status: 503 }),
      runAdmittedHttpTurn: async (_req, _policy, work) => work({} as never),
      requestMetricsLogContext: {},
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://api.commandcode.ai/provider/v1/embeddings");
    expect(captured[0]!.sessionId).toBeNull();
  });
});
