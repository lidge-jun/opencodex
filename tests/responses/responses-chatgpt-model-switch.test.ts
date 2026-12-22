import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction } from "../../src/adapters/openai-responses";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushNativeMainStartupReleases } from "../../src/codex/native-profile-startup";
import * as proxyEnv from "../../src/lib/proxy-env";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { startServer } from "../../src/server";
import { getActiveTurnCount } from "../../src/server/lifecycle";
import { prepareCodexWsRequest } from "../../src/server/responses/codex-ws-request";
import { buildWsTurnForwardHeaders } from "../../src/server/ws-bridge";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const createResponsesPassthroughAdapter = (
  ...args: Parameters<typeof createResponsesPassthroughAdapterProduction>
) => withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

const CANONICAL_FORWARD: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
};

const THIRD_PARTY_KEY: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://opencode.ai/zen/go/v1",
  authMode: "key",
  apiKey: "test-key",
};

const THIRD_PARTY_FORWARD: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://gateway.example/v1",
  authMode: "forward",
};

const OPENAI_API_KEY: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  authMode: "key",
  apiKey: "test-key",
};

function chatgptAppBody(extra: Record<string, unknown> = {}) {
  return {
    model: "gpt-6.2-sol",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    access_programs: { cyber: "standard" },
    request_country: "US",
    client_metadata: {
      thread_id: "thr-1",
      turn_id: "turn-1",
      "x-codex-turn-state": "ts-1",
      "x-codex-turn-metadata": "{\"turn_id\":\"turn-1\"}",
      ws_request_header_x_openai_internal_codex_responses_lite: "true",
    },
    ...extra,
  };
}

function sentBody(provider: OcxProviderConfig, rawBody: Record<string, unknown>) {
  const request = createResponsesPassthroughAdapter(provider).buildRequest({
    modelId: String(rawBody.model),
    context: { messages: [] },
    stream: true,
    options: {},
    _rawBody: rawBody,
  }, { headers: new Headers({ authorization: "Bearer token" }) });
  return JSON.parse(request.body) as Record<string, unknown>;
}

test("non-canonical Responses destinations strip request_country and client_metadata without mutating raw body", () => {
  const raw = chatgptAppBody();
  for (const provider of [THIRD_PARTY_KEY, THIRD_PARTY_FORWARD, OPENAI_API_KEY]) {
    const sent = sentBody(provider, raw);
    expect(sent).not.toHaveProperty("request_country");
    expect(sent).not.toHaveProperty("client_metadata");
  }
  expect(sentBody(THIRD_PARTY_KEY, raw)).not.toHaveProperty("access_programs");
  expect(sentBody(OPENAI_API_KEY, raw).access_programs).toEqual({ cyber: "standard" });
  expect(raw.request_country).toBe("US");
  expect(raw.client_metadata).toBeDefined();
});

test("canonical ChatGPT forward preserves request_country and client_metadata", () => {
  const raw = chatgptAppBody();
  const sent = sentBody(CANONICAL_FORWARD, raw);
  expect(sent.request_country).toBe("US");
  expect(sent.client_metadata).toEqual(raw.client_metadata);
  expect(sent.access_programs).toEqual({ cyber: "standard" });
});

const originalFetch = globalThis.fetch;
let previousHome: string | undefined;
let home: string;
let codex: IsolatedCodexHome;
let proxy: ReturnType<typeof startServer> | undefined;
let socket: WebSocket | undefined;
let configuredFetch: ReturnType<typeof spyOn> | undefined;
let captured: Array<{ url: string; headers: Headers; body: Record<string, unknown> }>;

function sseCompleted(model: string, id: string): Response {
  return new Response(`data: ${JSON.stringify({
    type: "response.completed",
    response: {
      id,
      object: "response",
      status: "completed",
      model,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  })}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for WebSocket turn");
    await Bun.sleep(2);
  }
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-chatgpt-switch-"));
  process.env.OPENCODEX_HOME = home;
  codex = installIsolatedCodexHome("ocx-chatgpt-switch-codex-");
  captured = [];
  configuredFetch = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const rawText = typeof init?.body === "string"
      ? init.body
      : input instanceof Request
        ? await input.clone().text()
        : "";
    const body = rawText ? JSON.parse(rawText) as Record<string, unknown> : {};
    captured.push({ url, headers, body });

    // Simulate strict non-canonical Responses upstreams that reject Codex-private parameters with HTTP 400.
    if (!url.startsWith("https://chatgpt.com/backend-api/codex")) {
      for (const forbidden of ["request_country", "client_metadata"]) {
        if (Object.hasOwn(body, forbidden)) {
          return new Response(JSON.stringify({
            error: { message: `Unknown parameter: '${forbidden}'.`, type: "invalid_request_error", param: forbidden },
          }), { status: 400, headers: { "content-type": "application/json" } });
        }
      }
    }
    if (url.endsWith("/responses/compact")) {
      return new Response(JSON.stringify({
        id: "cmp-1",
        object: "response.compaction",
        output: [{ type: "message", role: "user", content: [{ type: "input_text", text: "summary" }] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (body.stream === false) {
      return new Response(JSON.stringify({
        id: `resp-${captured.length}`,
        object: "response",
        status: "completed",
        model: String(body.model ?? "m"),
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return sseCompleted(String(body.model ?? "m"), `resp-${captured.length}`);
  });
});

afterEach(async () => {
  socket?.close();
  await proxy?.stop(true);
  await flushNativeMainStartupReleases();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(home);
  await flushWindowsSecretAclReapsBeforeRemoval(codex.path);
  configuredFetch?.mockRestore();
  codex.restore();
  removeTreeWithRetry(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  socket = undefined;
  proxy = undefined;
});

test("native /v1/responses/compact strips request_country and client_metadata on non-canonical providers", async () => {
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    codexAutoStart: false,
    clientIntegrations: { codex: false },
    apiKeys: [{ id: "k1", name: "k1", key: "local-admission-fixture", createdAt: "2026-11-08T00:00:00.000Z" }],
    defaultProvider: "openai-apikey",
    providers: {
      "openai-apikey": {
        adapter: "openai-responses",
        authMode: "key",
        apiKey: "sk-openai-fixture",
        baseUrl: "https://api.openai.com/v1",
        liveModels: false,
        models: ["gpt-5.4"],
      },
      thirdparty: {
        adapter: "openai-responses",
        authMode: "key",
        apiKey: "sk-thirdparty-fixture",
        baseUrl: "https://opencode.ai/zen/go/v1",
        supportsResponsesCompact: true,
        liveModels: false,
        models: ["grok-4"],
      },
    },
  } as OcxConfig);
  proxy = startServer(0);

  for (const model of ["openai-apikey/gpt-5.4", "thirdparty/grok-4"]) {
    const res = await originalFetch(new URL("/v1/responses/compact", proxy.url), {
      method: "POST",
      proxy: false,
      headers: { "content-type": "application/json", authorization: "Bearer local-admission-fixture" },
      body: JSON.stringify(chatgptAppBody({ model })),
    });
    expect(res.status).toBe(200);
  }

  expect(captured).toHaveLength(2);
  for (const entry of captured) {
    expect(entry.body).not.toHaveProperty("request_country");
    expect(entry.body).not.toHaveProperty("client_metadata");
  }
}, SERVER_BUDGET_MS);

test("WebSocket model switch clears stale Turn-1 handshake lite/turn headers and succeeds across providers", async () => {
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    codexAutoStart: false,
    websockets: true,
    clientIntegrations: { codex: false },
    defaultProvider: "chatgpt",
    providers: {
      chatgpt: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        liveModels: false,
        models: ["gpt-6.2-sol", "gpt-5.4"],
      },
      thirdparty: {
        adapter: "openai-responses",
        authMode: "key",
        apiKey: "sk-thirdparty-fixture",
        baseUrl: "https://opencode.ai/zen/go/v1",
        liveModels: false,
        models: ["grok-4"],
      },
    },
  } as OcxConfig);
  proxy = startServer(0);

  const wsUrl = new URL("/v1/responses", proxy.url);
  wsUrl.protocol = "ws:";
  const frames: Array<{ type: string; error?: unknown }> = [];
  socket = new WebSocket(wsUrl, {
    headers: {
      authorization: "Bearer chatgpt-caller-token",
      "chatgpt-account-id": "acct-1",
      "x-openai-internal-codex-responses-lite": "true",
      "x-codex-turn-state": "stale-turn-1-state",
      "x-codex-turn-metadata": "{\"turn_id\":\"turn-1\"}",
      "x-client-request-id": "req-turn-1",
    },
  });
  socket.addEventListener("message", event => frames.push(JSON.parse(String(event.data))));
  await until(() => socket!.readyState === WebSocket.OPEN);

  // Turn 1: Lite model on canonical ChatGPT forward.
  socket.send(JSON.stringify({
    type: "response.create",
    ...chatgptAppBody({
      model: "chatgpt/gpt-6.2-sol",
      client_metadata: {
        thread_id: "thr-1",
        turn_id: "turn-1",
        "x-codex-turn-state": "stale-turn-1-state",
        "x-codex-turn-metadata": "{\"turn_id\":\"turn-1\"}",
        ws_request_header_x_openai_internal_codex_responses_lite: "true",
      },
    }),
  }));
  await until(() => frames.some(f => f.type === "response.completed" || f.type === "error") && getActiveTurnCount() === 0);
  expect(frames.some(f => f.type === "response.completed")).toBe(true);

  // Turn 2: Switch model on the SAME WebSocket to a non-Lite canonical model with lite: "false"
  // and no turn-state/turn-metadata.
  frames.length = 0;
  socket.send(JSON.stringify({
    type: "response.create",
    ...chatgptAppBody({
      model: "chatgpt/gpt-5.4",
      client_metadata: {
        thread_id: "thr-1",
        turn_id: "turn-2",
        ws_request_header_x_openai_internal_codex_responses_lite: "false",
      },
    }),
  }));
  await until(() => frames.some(f => f.type === "response.completed" || f.type === "error") && getActiveTurnCount() === 0);
  expect(frames.some(f => f.type === "response.completed")).toBe(true);

  // Turn 3: Switch model on the SAME WebSocket without client_metadata at all.
  frames.length = 0;
  socket.send(JSON.stringify({
    type: "response.create",
    model: "chatgpt/gpt-6.2-sol",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "turn 3" }] }],
  }));
  await until(() => frames.some(f => f.type === "response.completed" || f.type === "error") && getActiveTurnCount() === 0);
  expect(frames.some(f => f.type === "response.completed")).toBe(true);

  // Turn 4: Switch model on the SAME WebSocket to a strict third-party Responses provider.
  frames.length = 0;
  socket.send(JSON.stringify({
    type: "response.create",
    ...chatgptAppBody({ model: "thirdparty/grok-4" }),
  }));
  await until(() => frames.some(f => f.type === "response.completed" || f.type === "error") && getActiveTurnCount() === 0);
  expect(frames.filter(f => f.type === "error")).toEqual([]);
  expect(frames.some(f => f.type === "response.completed")).toBe(true);

  expect(captured).toHaveLength(4);

  // Verify Turn 2 did NOT inherit stale Turn-1 handshake headers and prepareCodexWsRequest keeps lite="false".
  const turn2 = captured[1]!;
  expect(turn2.headers.get("x-openai-internal-codex-responses-lite")).toBe("false");
  expect(turn2.headers.get("x-codex-turn-state")).toBeNull();
  expect(turn2.headers.get("x-codex-turn-metadata")).toBeNull();
  expect(turn2.headers.get("x-client-request-id")).toBeNull();
  const preparedTurn2 = prepareCodexWsRequest(turn2.url, {
    method: "POST",
    headers: turn2.headers,
    body: JSON.stringify(turn2.body),
  });
  expect(preparedTurn2).not.toBeNull();
  const preparedFrame2 = JSON.parse(preparedTurn2!.frameText) as { client_metadata?: Record<string, string> };
  expect(preparedFrame2.client_metadata?.ws_request_header_x_openai_internal_codex_responses_lite).toBe("false");
  expect(preparedFrame2.client_metadata).not.toHaveProperty("x-codex-turn-state");
  expect(preparedFrame2.client_metadata).not.toHaveProperty("x-codex-turn-metadata");

  // Verify Turn 3 (model changed from gpt-5.4 -> gpt-6.2-sol, no client_metadata) dropped stale lite/turn headers.
  const turn3 = captured[2]!;
  expect(turn3.headers.get("x-openai-internal-codex-responses-lite")).toBeNull();
  expect(turn3.headers.get("x-codex-turn-state")).toBeNull();
  expect(turn3.headers.get("x-codex-turn-metadata")).toBeNull();

  // Verify Turn 4 (third-party provider) received a clean wire body without ChatGPT-private fields.
  const turn4 = captured[3]!;
  expect(turn4.body).not.toHaveProperty("request_country");
  expect(turn4.body).not.toHaveProperty("client_metadata");
  expect(turn4.body).not.toHaveProperty("access_programs");
}, SERVER_BUDGET_MS);

test("buildWsTurnForwardHeaders honors frame metadata on Turn 1 and strips stale per-turn headers on Turn 2+", () => {
  const handshake = new Headers({
    authorization: "Bearer tok",
    "x-openai-internal-codex-responses-lite": "true",
    "x-codex-turn-state": "ts-1",
    "x-codex-turn-metadata": "{\"turn_id\":\"t1\"}",
    "x-client-request-id": "req-1",
  });

  // Turn 1 with explicit client_metadata overrides handshake lite immediately.
  const turn1 = buildWsTurnForwardHeaders(handshake, {
    model: "gpt-5.4",
    client_metadata: {
      ws_request_header_x_openai_internal_codex_responses_lite: "false",
      "x-codex-turn-state": "ts-frame-1",
    },
  }, { isSubsequentTurn: false, previousModel: undefined });
  expect(turn1.get("x-openai-internal-codex-responses-lite")).toBe("false");
  expect(turn1.get("x-codex-turn-state")).toBe("ts-frame-1");
  expect(turn1.get("x-codex-turn-metadata")).toBe("{\"turn_id\":\"t1\"}");

  // Turn 2 on the same model clears stale per-turn headers when omitted, keeps handshake lite when unchanged.
  const turn2SameModel = buildWsTurnForwardHeaders(handshake, {
    model: "gpt-6.2-sol",
  }, { isSubsequentTurn: true, previousModel: "gpt-6.2-sol" });
  expect(turn2SameModel.get("x-openai-internal-codex-responses-lite")).toBe("true");
  expect(turn2SameModel.get("x-codex-turn-state")).toBeNull();
  expect(turn2SameModel.get("x-codex-turn-metadata")).toBeNull();
  expect(turn2SameModel.get("x-client-request-id")).toBeNull();

  // Turn 2 switching models without frame lite clears stale handshake lite as well.
  const turn2Switched = buildWsTurnForwardHeaders(handshake, {
    model: "gpt-5.4",
  }, { isSubsequentTurn: true, previousModel: "gpt-6.2-sol" });
  expect(turn2Switched.get("x-openai-internal-codex-responses-lite")).toBeNull();
  expect(turn2Switched.get("x-codex-turn-state")).toBeNull();
  expect(turn2Switched.get("authorization")).toBe("Bearer tok");
});
