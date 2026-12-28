import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { getDefaultConfig } from "../../src/config";
import { REPLAY_REFUSAL_MESSAGE } from "../../src/lib/upstream-retry";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import { handleResponses } from "../../src/server/responses";
import { addFinalRequestLog, httpStatusForRequestLogTerminal, type RequestLogContext } from "../../src/server/request-log";
import { expandPreviousResponseInput } from "../../src/responses/state";
import { setRelayPlatformForTests } from "../../src/server/responses/passthrough-delivery";
import {
  BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
  bufferedResponsesReadOptions,
  collectBufferedResponsesSse,
  inspectBufferedResponsesTerminal,
} from "../../src/server/responses/buffered-sse-json";
import type { HandleResponsesOptions } from "../../src/server/responses/core";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { withTestTranslatorBudget } from "../helpers/translator-budget";
import { repoPath } from "../helpers/repo-root";
import * as pacing from "../../src/providers/request-pacing";
import * as adapterResolve from "../../src/server/adapter-resolve";

const provider: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: CODEX_FORWARD_BASE_URL,
  authMode: "forward",
  codexAccountMode: "direct",
  upstreamWebsocket: false,
};

const config: OcxConfig = {
  ...getDefaultConfig(),
  port: 0,
  defaultProvider: "openai",
  providers: { openai: provider },
};

const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;

afterEach(() => {
  globalThis.fetch = originalFetch;
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  setRelayPlatformForTests(undefined);
});

function requestBody(stream: boolean, store: boolean): Record<string, unknown> {
  return {
    model: "openai/gpt-5.6-sol",
    input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
    stream,
    store,
  };
}

const ENCRYPTED_FUNCTION_OUTPUT = `${Buffer.concat([
  Buffer.from([0x80]),
  Buffer.alloc(8),
  Buffer.alloc(16),
  Buffer.alloc(16),
  Buffer.alloc(32),
]).toString("base64url")}==`;

function encryptedFunctionOutputBody(): Record<string, unknown> {
  return {
    model: "openai/gpt-5.6-sol",
    stream: false,
    store: false,
    input: [
      { type: "function_call", call_id: "call_6162", name: "lookup", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "call_6162",
        output: [
          { type: "encrypted_content", encrypted_content: ENCRYPTED_FUNCTION_OUTPUT },
          { type: "input_text", text: "visible result" },
        ],
      },
      { role: "user", content: [{ type: "input_text", text: "continue" }] },
    ],
  };
}

function call(
  body: Record<string, unknown>,
  options: HandleResponsesOptions = {},
  requestConfig: OcxConfig = config,
  log: RequestLogContext = { model: "", provider: "" },
): Promise<Response> {
  releaseSpendHome = acquireOwnedSpendHome();
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer fixture-forward-token",
    },
    body: JSON.stringify(body),
  }), requestConfig, log, options);
}

function sseEvent(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

describe("physical hosted image replay safety", () => {
  test("a queued replacement is refused if credential rebuilding adds a hosted tool", async () => {
    const sent: Record<string, unknown>[] = [];
    let releaseQueue!: () => void;
    let queued!: () => void;
    const queueGate = new Promise<void>(resolve => { releaseQueue = resolve; });
    const queuedSignal = new Promise<void>(resolve => { queued = resolve; });
    const waitForSlot = pacing.waitForProviderRequestSlot;
    const resolveAdapter = adapterResolve.resolveAdapter;
    const built: Record<string, unknown>[] = [];
    const adapterSpy = spyOn(adapterResolve, "resolveAdapter").mockImplementation((...args) => {
      const adapter = resolveAdapter(...args);
      const build = adapter.buildRequest.bind(adapter);
      adapter.buildRequest = async (...buildArgs) => {
        const request = await build(...buildArgs);
        built.push(JSON.parse(request.body) as Record<string, unknown>);
        return request;
      };
      return adapter;
    });
    let waits = 0;
    const spy = spyOn(pacing, "waitForProviderRequestSlot").mockImplementation(async (...args) => {
      if (++waits === 2) { queued(); await queueGate; }
      return waitForSlot(...args);
    });
    globalThis.fetch = (async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (sent.length === 1) throw Object.assign(new Error("fixture reset"), { code: "ECONNRESET" });
      return new Response(sseEvent("response.completed", { response: { id: "replacement", status: "completed", output: [] } }), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const fixture: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://provider.example.test/v1",
      authMode: "key", apiKey: "fixture-key", retryOnReset: {}, apiKeySelectionRevision: "initial",
      requestPacing: { enabled: true, maxConcurrentRequests: 1 } };
    const requestConfig: OcxConfig = { ...config, defaultProvider: "fixture", providers: { fixture } };
    try {
      const pending = call({ ...requestBody(true, false), model: "fixture/gpt-5.6-sol", tools: [{ type: "function", name: "image_gen.imagegen", parameters: { type: "object", properties: {} } }] }, {}, requestConfig);
      await queuedSignal;
      fixture.modelPreferHostedTools = { "gpt-5.6-sol": ["image_generation"] };
      fixture.apiKeySelectionRevision = "changed";
      releaseQueue();
      const response = await pending;
      const text = await response.text();
      expect(built.length).toBeGreaterThanOrEqual(2);
      expect(built.at(-1)?.tools).toContainEqual({ type: "image_generation" });
      expect(sent).toHaveLength(1);
      expect(text).toContain("upstream_reset_replay_refused");
      expect(text).not.toContain("replacement");
    } finally { releaseQueue(); spy.mockRestore(); adapterSpy.mockRestore(); pacing.resetProviderRequestPacingForTest(); }
  });

  test.each([false, true])("a purely client-executed tool can use the replacement grant (combo=%s)", async combo => {
    const sent: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const event = sent.length === 1
        ? sseEvent("response.created", { response: { id: "original", status: "in_progress", output: [] } })
        : sseEvent("response.completed", { response: { id: "replacement", status: "completed", output: [] } });
      return new Response(event, { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const requestConfig: OcxConfig = { ...config, providers: { openai: { ...provider, retryOnReset: {} },
      ...(combo ? { fixture: { adapter: "openai-responses", baseUrl: "https://provider.example.test/v1", authMode: "key", apiKey: "fixture-key", retryOnReset: {} } } : {}) },
      ...(combo ? { combos: { replay: { strategy: "failover", targets: [{ provider: "fixture", model: "gpt-5.6-sol" }] } } } : {}) };
    const response = await call({ ...requestBody(true, false), ...(combo ? { model: "combo/replay" } : {}), tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }, {}, requestConfig);
    const text = await response.text();
    expect(sent).toHaveLength(2);
    expect(text).toContain("replacement");
  });

  test("an exhausted replacement grant cannot send a third client-tool request", async () => {
    let sends = 0;
    globalThis.fetch = (async () => {
      sends++;
      return new Response(sseEvent("response.created", { response: { id: `attempt_${sends}`, status: "in_progress", output: [] } }), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const requestConfig: OcxConfig = { ...config, providers: { openai: { ...provider, retryOnReset: { enabled: true, replacements: 1 } } } };
    const response = await call({ ...requestBody(true, false), tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }, {}, requestConfig);
    await response.text();
    expect(sends).toBe(2);
  });

  for (const ending of ["eof", "reset", "pre-header"] as const) {
    test(`does not resend a substituted image tool after ${ending}`, async () => {
      const sent: Record<string, unknown>[] = [];
      const prelude = sseEvent("response.created", { response: { id: "original", status: "in_progress", output: [] } });
      globalThis.fetch = (async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (sent.length > 1) return new Response(sseEvent("response.completed", { response: { id: "replacement", status: "completed", output: [] } }), { headers: { "content-type": "text/event-stream" } });
        if (ending === "pre-header") throw Object.assign(new Error("fixture reset"), { code: "ECONNRESET" });
        let first = true;
        return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
          if (first) { first = false; controller.enqueue(new TextEncoder().encode(prelude)); }
          else if (ending === "eof") controller.close();
          else controller.error(Object.assign(new Error("fixture reset"), { code: "ECONNRESET" }));
        } }), { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      const requestConfig: OcxConfig = { ...config, defaultProvider: "fixture", providers: { fixture: { ...provider, baseUrl: "https://provider.example.test/v1", authMode: "key", apiKey: "fixture-key", retryOnReset: {},
        modelPreferHostedTools: { "gpt-5.6-sol": ["image_generation"] } } } };
      const response = await call({ ...requestBody(true, false), model: "fixture/gpt-5.6-sol", tools: [{ type: "function", name: "image_gen.imagegen", parameters: { type: "object", properties: {} } }] }, {}, requestConfig);
      let text = "";
      let readError: unknown;
      try { text = await response.text(); } catch (error) { readError = error; }
      expect(sent[0]?.tools).toContainEqual({ type: "image_generation" });
      expect(sent).toHaveLength(1);
      if (ending === "eof") expect(text).toContain("original");
      if (ending === "reset") expect(readError ? String(readError) : text).toContain("fixture reset");
      if (ending === "pre-header") expect(text).toContain("upstream_reset_replay_refused");
      expect(text).not.toContain("replacement");
    });
  }
});

describe("canonical ChatGPT transport for non-streaming Responses callers (#6162)", () => {
  for (const stream of [true, false]) {
    test.each([
      ["empty error object", { error: {} }],
      ["empty last_error string", { last_error: "" }],
      ["null error fields", { error: { type: null, code: null, message: null } }],
    ] as const)(`placeholder completion still delivers the answer (stream=${stream}, %s)`, async (name, placeholder) => {
      const log: RequestLogContext = { model: "", provider: "" };
      const completed = { id: `resp_placeholder_${name.replaceAll(" ", "_")}_${stream}`, status: "completed", ...placeholder,
        output: [{ type: "message", id: "msg_answer", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "fixture answer", annotations: [] }] }] };
      globalThis.fetch = (async () => new Response(sseEvent("response.completed", { response: completed }), {
        headers: { "content-type": "text/event-stream" },
      })) as typeof fetch;
      const resp = await call(requestBody(stream, true), {}, config, log);
      const text = await resp.text();
      const outcome = log.observedTerminalStatus;
      expect({ http: resp.status, outcome, logged: outcome && httpStatusForRequestLogTerminal(outcome, log), text }).toEqual({
        http: 200, outcome: "completed", logged: 200, text: expect.stringContaining("fixture answer"),
      });
    });
  }

  test.each(["refusal-only", "last_error", "nested-last_error", "root-code", "standalone-root-code", "standalone-snapshot-code", "incomplete-code", "cause-code", "cause-veto", "retryable-false", "ordinary"] as const)(
    "buffered completed error preserves the client retry contract (%s)", async variant => {
      const generic = { type: "server_error", code: "server_error", message: "fixture private diagnostic" };
      const refusal = { code: "upstream_response_refused", message: generic.message };
      const incomplete = variant === "incomplete-code";
      const standalone = variant.startsWith("standalone-");
      const response = { id: "resp_completion_veto", status: incomplete ? "incomplete" : "completed", output: [],
        ...(variant === "standalone-snapshot-code" ? refusal : {}),
        error: standalone ? undefined : variant === "refusal-only" ? refusal : { ...generic,
          ...(variant === "cause-code" ? { cause: refusal } : {}),
          ...(variant === "cause-veto" ? { cause: { retryable: false } } : {}),
        },
        ...(variant === "nested-last_error" || incomplete ? { last_error: refusal } : {}),
        ...(variant === "retryable-false" ? { retryable: false } : {}),
      };
      let sends = 0;
      globalThis.fetch = (async () => {
        sends++;
        return new Response(sseEvent(incomplete ? "response.incomplete" : "response.completed", {
          response, ...(variant === "standalone-root-code" ? refusal : variant === "root-code" ? { code: refusal.code } : {}), ...(variant === "last_error" ? { last_error: refusal } : {}),
        }), { headers: { "content-type": "text/event-stream", "retry-after": "60" } });
      }) as typeof fetch;
      const result = await call(requestBody(false, true));
      const body = await result.json();
      expect({ sends, status: result.status, code: body.error.code,
        retry: result.headers.get("x-should-retry"), delay: result.headers.get("retry-after"),
      }).toEqual({ sends: 1, status: variant.endsWith("error") || variant.endsWith("-code") || variant === "refusal-only" ? 429 : 502,
        code: variant.endsWith("error") || variant.endsWith("-code") || variant === "refusal-only" ? refusal.code : generic.code,
        retry: variant === "ordinary" ? null : "false", delay: variant === "ordinary" ? "60" : null });
      if (variant !== "ordinary") expect(body.error.message).not.toContain(generic.message);
      if (incomplete) expect(body.retryable).toBe(false);
    },
  );

  test.each([false, true])("buffered quota verdict on a completed frame settles usage without replay (pooled combo=%s)", async pooledCombo => {
    const log: RequestLogContext = { model: "", provider: "" };
    const id = `resp_buffered_quota_completion_${pooledCombo}`;
    const error = { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Fixture quota failure" };
    const completed = { id, status: "completed", error, output: [],
      usage: { input_tokens: 13, output_tokens: 7, total_tokens: 20 } };
    const model = "gpt-5.6-sol";
    const backupModel = "fixture-backup";
    const sent: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      const outboundModel = JSON.parse(String(init?.body)).model as string;
      sent.push(outboundModel);
      if (outboundModel === backupModel) {
        return Response.json({ id: "resp_backup", status: "completed", output: [] });
      }
      return new Response(sseEvent("response.completed", { response: completed }), {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    const request = requestBody(false, true);
    let requestConfig = config;
    if (pooledCombo) {
      const accountId = "buffered-quota-fixture";
      saveCodexAccountCredential(accountId, {
        accessToken: "fixture-pool-access", refreshToken: "fixture-pool-refresh",
        expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "fixture-pool-account",
      });
      request.model = "combo/buffered-quota";
      requestConfig = {
        ...config,
        codexAccounts: [{ id: accountId, email: "pool@example.test", isMain: false }],
        activeCodexAccountId: accountId,
        autoSwitchThreshold: 0,
        providers: {
          openai: { ...provider, codexAccountMode: "pool" },
          backup: { adapter: "openai-responses", baseUrl: "https://backup.example.test/v1",
            authMode: "key", apiKey: "fixture-backup-key" },
        },
        combos: { "buffered-quota": { strategy: "failover", targets: [
          { provider: "openai", model }, { provider: "backup", model: backupModel },
        ] } },
      };
    }
    const resp = await call(request, {}, requestConfig, log);
    expect({ status: resp.status, sent }).toEqual({ status: 429, sent: [model] });
    const body = await resp.json();
    const settle = spyOn(log.spendTracker!, "settle");
    try {
      addFinalRequestLog("fixture-buffered-quota", Date.now(), log, resp.status, undefined, () => {});
      const next = { previous_response_id: id, input: "retry" };
      expect({ status: resp.status, body, terminal: log.observedTerminalStatus, settled: settle.mock.calls,
        replay: expandPreviousResponseInput(next) }).toMatchObject({
        status: 429, body: { error: { code: "rate_limit_exceeded" } }, terminal: "failed",
        settled: [[{ inputTokens: 13, outputTokens: 7 }]], replay: next,
      });
      expect(expandPreviousResponseInput(next)).toEqual(next);
    } finally {
      settle.mockRestore();
    }
  });

  test.each([false, true])("forces upstream SSE without changing explicit store:%s", store => {
    const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter(provider));
    const parsed = {
      modelId: "gpt-5.6-sol",
      context: { messages: [] },
      stream: false,
      options: {},
      _rawBody: { model: "gpt-5.6-sol", input: "ping", stream: false, store },
    } as OcxParsedRequest;
    const built = adapter.buildRequest(parsed, { headers: new Headers() });
    const outbound = JSON.parse(built.body) as Record<string, unknown>;
    expect(outbound.stream).toBe(true);
    expect(outbound.store).toBe(store);
    built.releaseBodyObservation?.();
  });

  test("forces upstream SSE when the client omitted stream", () => {
    const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter(provider));
    const built = adapter.buildRequest({
      modelId: "gpt-5.6-sol",
      context: { messages: [] },
      stream: false,
      options: {},
      _rawBody: { model: "gpt-5.6-sol", input: "ping", store: false },
    } as OcxParsedRequest, { headers: new Headers() });
    expect(JSON.parse(built.body)).toMatchObject({ stream: true, store: false });
    built.releaseBodyObservation?.();
  });

  test("does not coerce a noncanonical forward gateway", () => {
    const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter({
      ...provider,
      baseUrl: "https://forward.example.test/v1",
    }));
    const built = adapter.buildRequest({
      modelId: "routed-model",
      context: { messages: [] },
      stream: false,
      options: {},
      _rawBody: { model: "routed-model", input: "ping", stream: false, store: true },
    } as OcxParsedRequest, { headers: new Headers() });
    expect(JSON.parse(built.body)).toMatchObject({ stream: false, store: true });
    built.releaseBodyObservation?.();
  });

  test("missing Content-Type still returns complete JSON with structured output and accounting", async () => {
    const terminal = {
      id: "resp_nonstream",
      object: "response",
      created_at: 1_800_000_000,
      status: "completed",
      model: "gpt-5.6-sol",
      store: true,
      output: [
        {
          type: "reasoning", id: "rs_1", status: "completed",
          summary: [{ type: "summary_text", text: "brief rationale" }],
          content: [{ type: "reasoning_text", text: "private rationale" }],
          encrypted_content: "opaque-reasoning",
        },
        {
          type: "message", id: "msg_1", status: "completed", role: "assistant",
          content: [
            { type: "output_text", text: "answer", annotations: [{ type: "url_citation", url: "https://example.test", title: "source", start_index: 0, end_index: 6 }] },
            { type: "refusal", refusal: "declined detail" },
          ],
        },
        { type: "function_call", id: "fc_1", status: "completed", call_id: "call_1", name: "lookup", arguments: "{\"q\":\"x\"}" },
        { type: "custom_tool_call", id: "ctc_1", status: "completed", call_id: "call_2", name: "patch", input: "*** Begin Patch" },
      ],
      usage: {
        input_tokens: 17,
        output_tokens: 9,
        total_tokens: 26,
        input_tokens_details: { cached_tokens: 3 },
        output_tokens_details: { reasoning_tokens: 4 },
        subscription: { window: "fixture" },
      },
    };
    let outbound: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(new TextEncoder().encode([
        sseEvent("response.created", { response: { ...terminal, status: "in_progress", output: [] } }),
        ...terminal.output.map((item, output_index) => sseEvent("response.output_item.done", { output_index, item })),
        // Canonical streams may leave the terminal output sparse; the shared inspector must
        // reconstruct every structured item from output_item.done without losing terminal fields.
        sseEvent("response.completed", { response: { ...terminal, output: [] } }),
        "data: [DONE]\n\n",
      ].join("")), { headers: { "x-codex-turn-id": "turn-6162" } });
    }) as typeof fetch;
    const terminals: string[] = [];
    const completedModels: string[] = [];

    const response = await call(requestBody(false, true), {
      onNativePassthroughTerminal: status => terminals.push(status),
      onResponseComplete: model => completedModels.push(model),
    });

    expect(outbound?.stream).toBe(true);
    expect(outbound?.store).toBe(true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-codex-turn-id")).toBe("turn-6162");
    expect(await response.json()).toEqual(terminal);
    expect(terminals).toEqual(["completed"]);
    expect(completedModels).toEqual(["gpt-5.6-sol"]);
  });

  test("omitted stream is negotiated as JSON end-to-end while upstream receives true", async () => {
    let outbound: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(sseEvent("response.completed", { response: {
        id: "resp_omitted", status: "completed", model: "gpt-5.6-sol", output: [],
      } }), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const body = requestBody(false, false);
    delete body.stream;

    const response = await call(body);

    expect(outbound?.stream).toBe(true);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject({ id: "resp_omitted", status: "completed", output: [] });
  });

  test.each([false, true])("redacts echoed pooled bearer in failed terminal for stream:%s", async stream => {
    const bearer = "fixture-pooled-bearer-123456789";
    const failed = {
      id: `resp_failed_secret_${stream}`,
      status: "failed",
      output: [{
        type: "message", id: "msg_secret_echo", status: "completed", role: "assistant",
        content: [{ type: "output_text", text: "fixture-forward-token", annotations: [] }],
      }],
      error: { type: "server_error", code: "upstream_error", message: `upstream saw Bearer ${bearer}` },
      last_error: {
        message: `Authorization: Bearer ${bearer}`,
        detail: "raw echo fixture-forward-token",
      },
      metadata: { diagnostic: "selected fixture-forward-token" },
    };
    globalThis.fetch = (async () => new Response(`: fixture-forward-token\n${sseEvent("response.failed", {
      response: failed, detail: "outer fixture-forward-token",
    })}`, {
      headers: { "content-type": "text/event-stream" },
    })) as typeof fetch;

    const response = await call(requestBody(stream, true));
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain(bearer);
    expect(text).not.toContain("fixture-forward-token");
    expect(text).toContain("[REDACTED]");
    if (stream) {
      expect(text).toContain("event: response.failed");
      expect(text).toContain("[REDACTED]");
      expect(text).not.toContain(": fixture-forward-token");
    } else {
      const json = JSON.parse(text) as typeof failed;
      expect(json).toMatchObject({ id: failed.id, status: "failed", error: {
        type: "server_error", code: "upstream_error", message: "upstream saw Bearer [REDACTED]",
      } });
      expect(json.last_error.message).toContain("[REDACTED]");
    }
    const next = { model: "openai/gpt-5.6-sol", previous_response_id: failed.id, input: "retry" };
    expect(expandPreviousResponseInput(next)).toEqual(next);
  });

  test("missing Content-Type keeps canonical non-stream opaque-state recovery on the SSE path", async () => {
    const outbound: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      outbound.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (outbound.length === 1) {
        return new Response(new TextEncoder().encode(sseEvent("response.failed", { response: {
          id: "resp_ciphertext_rejected",
          status: "failed",
          output: [],
          error: {
            message: "Encrypted function output content could not be decrypted or decoded.",
            type: "server_error",
            code: null,
          },
        } })));
      }
      return new Response(new TextEncoder().encode(sseEvent("response.completed", { response: {
        id: "resp_ciphertext_recovered",
        status: "completed",
        model: "gpt-5.6-sol",
        output: [],
      } })));
    }) as typeof fetch;

    const response = await call(encryptedFunctionOutputBody());
    const json = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(json).toMatchObject({ id: "resp_ciphertext_recovered", status: "completed" });
    expect(outbound).toHaveLength(2);
    expect(outbound.map(body => body.stream)).toEqual([true, true]);
    expect(JSON.stringify(outbound[0])).toContain("encrypted_content");
    expect(JSON.stringify(outbound[1])).not.toContain("encrypted_content");
    expect(JSON.stringify(outbound[1])).toContain("[encrypted content omitted]");
  });

  test("missing Content-Type keeps canonical non-stream pre-output reset recovery on the SSE path", async () => {
    const outbound: Array<Record<string, unknown>> = [];
    const created = new TextEncoder().encode(sseEvent("response.created", { response: {
      id: "resp_reset_first",
      status: "in_progress",
      output: [],
    } }));
    globalThis.fetch = (async (_input, init) => {
      outbound.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (outbound.length === 1) {
        let emitted = false;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!emitted) {
              emitted = true;
              controller.enqueue(created);
              return;
            }
            controller.error(Object.assign(new Error("fixture body reset before output"), { code: "ECONNRESET" }));
          },
        }));
      }
      return new Response(new TextEncoder().encode(sseEvent("response.completed", { response: {
        id: "resp_reset_recovered",
        status: "completed",
        model: "gpt-5.6-sol",
        output: [],
      } })));
    }) as typeof fetch;

    const resetConfig: OcxConfig = {
      ...config,
      providers: { openai: { ...provider, retryOnReset: {} } },
    };
    const response = await call(requestBody(false, false), {}, resetConfig);
    const json = await response.json() as Record<string, unknown>;

    expect(response.status, JSON.stringify(json)).toBe(200);
    expect(json).toMatchObject({ id: "resp_reset_recovered", status: "completed" });
    expect(outbound).toHaveLength(2);
    expect(outbound.map(body => body.stream)).toEqual([true, true]);
  });

  test.each([
    ["self-contained buffered", false, false, true, false, 2],
    ["self-contained streaming", true, false, true, false, 2],
    ["no opt-in", false, false, false, false, 1],
    ["stored request", false, true, true, false, 1],
    ["persistent EOF", false, false, true, true, 2],
  ] as const)("clean prelude EOF recovery: %s", async (_name, stream, store, enabled, persistent, expectedSends) => {
    let sends = 0;
    globalThis.fetch = (async () => {
      sends++;
      const first = sseEvent("response.created", { response: { id: "resp_first", status: "in_progress", output: [] } });
      const completed = sseEvent("response.completed", { response: {
        id: "resp_replacement", status: "completed", model: "gpt-5.6-sol", output: [],
      } });
      return new Response(sends === 1 || persistent ? first : completed, { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const resetConfig: OcxConfig = {
      ...config, providers: { openai: { ...provider, ...(enabled ? { retryOnReset: {} } : {}) } },
    };
    const response = await call(requestBody(stream, store), {}, resetConfig);
    const text = await response.text();
    expect(sends).toBe(expectedSends);
    if (expectedSends === 2 && !persistent) {
      expect(response.status).toBe(200);
      expect(text).toContain("resp_replacement");
      expect(text).not.toContain("resp_first");
    } else {
      expect(text).not.toContain("resp_replacement");
    }
  });

  const selectionMatrix = (["eof", "reset"] as const).flatMap(ending => ([[true, false], [false, false], [true, true], [false, true]] as const)
    .map(([stream, combo]) => [ending, stream, combo] as const));
  const metadataHeaders = (turn: string, requestId: string, remaining: string): Record<string, string> => ({
    "content-type": "text/event-stream", "x-codex-turn-state": turn, "x-request-id": requestId,
    "x-ratelimit-remaining-requests": remaining,
  });
  const metadataConfig = (combo: boolean): OcxConfig => ({ ...config, providers: { openai: { ...provider, retryOnReset: {} },
    ...(combo ? { fixture: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
      baseUrl: "https://provider.example/v1", retryOnReset: {} } } : {}) },
    ...(combo ? { combos: { metadata: { strategy: "failover", targets: [{ provider: "fixture", model: "gpt-5.6-sol" }] } } } : {}) });
  const metadataBody = (stream: boolean, combo: boolean) => ({ ...requestBody(stream, false), ...(combo ? { model: "combo/metadata" } : {}) });
  /** A created prelude, then a pre-output EOF or connection reset once `gate` opens. */
  const preludeThenEnd = (ending: "eof" | "reset", headers: Record<string, string>, waiting?: () => void, gate?: Promise<void>,
    cancel?: () => unknown) => {
    let sent = false;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(sseEvent("response.created", { response: { id: "resp_original", status: "in_progress", output: [] } })));
          return;
        }
        waiting?.();
        await gate;
        if (ending === "eof") controller.close();
        else controller.error(Object.assign(new Error("fixture pre-output reset"), { code: "ECONNRESET" }));
      },
      cancel,
    }, { highWaterMark: 0 }), { headers });
  };
  const trackedReplacement = (state: { cancelled: boolean }) => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new TextEncoder().encode(sseEvent("response.completed", {
      response: { id: "resp_replacement", status: "completed", output: [] },
    }))); controller.close(); },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 }), { headers: metadataHeaders("second", "second-id", "6") });
  const flushMicrotasks = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };

  test.each(selectionMatrix)("publishes a pre-head %s replacement with its own metadata (stream=%s, combo=%s)", async (ending, stream, combo) => {
    let sends = 0;
    const replacement = { cancelled: false };
    const outboundTurnState: (string | null)[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sends++;
      outboundTurnState.push(new Headers(init?.headers).get("x-codex-turn-state"));
      if (sends === 1) return preludeThenEnd(ending, metadataHeaders("first", "first-id", "7"));
      if (sends === 2) return trackedReplacement(replacement);
      return new Response(sseEvent("response.completed", { response: { id: "resp_follow_up", status: "completed", output: [] } }),
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const resetConfig = metadataConfig(combo);
    const response = await call(metadataBody(stream, combo), {}, resetConfig);
    const text = await response.text();
    expect(sends).toBe(2);
    expect(response.status).toBe(200);
    expect(text).toContain("resp_replacement");
    expect(text).not.toContain("resp_original");
    expect(replacement.cancelled).toBe(false);
    expect(response.headers.get("x-ratelimit-remaining-requests")).toBe("6");
    const handle = response.headers.get("x-codex-turn-state");
    expect(handle).not.toBeNull();
    // A key-auth combo target never receives a client turn state; the direct route redeems it.
    if (combo) return;
    // The client echoes the published turn state; it must redeem to the replacement's token.
    const followUp = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer fixture-forward-token", "x-codex-turn-state": handle! },
      body: JSON.stringify(metadataBody(true, combo)),
    }), resetConfig, { model: "", provider: "" });
    await followUp.text();
    expect(sends).toBe(3);
    expect(outboundTurnState[2]).toBe("second");
  });

  test.each(selectionMatrix)("a heartbeat commits the original head before a later %s (stream=%s, combo=%s)", async (ending, stream, combo) => {
    jest.useFakeTimers();
    let sends = 0;
    const replacement = { cancelled: false };
    const gate = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    globalThis.fetch = (async () => {
      sends++;
      return sends === 1
        ? preludeThenEnd(ending, metadataHeaders("first", "first-id", "7"), waiting.resolve, gate.promise)
        : trackedReplacement(replacement);
    }) as typeof fetch;
    const pending = call(metadataBody(stream, combo), {}, metadataConfig(combo));
    try {
      // Selection is still open: the prelude is held and the upstream has not ended.
      await waiting.promise;
      await flushMicrotasks();
      expect(sends).toBe(1);
      jest.advanceTimersByTime(15_000);
      await flushMicrotasks();
      let text = "";
      let response: Response;
      if (stream && !combo) {
        // The direct client already holds the original head and an immediate keepalive.
        response = await pending;
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toBe(": keepalive\n\n");
        gate.resolve();
        for (;;) {
          const next = await reader.read().catch(() => ({ done: true as const, value: undefined }));
          if (next.done) break;
          text += new TextDecoder().decode(next.value);
        }
      } else {
        gate.resolve();
        response = await pending;
        text = await response.text();
      }
      expect(sends).toBe(2);
      if (ending === "reset") {
        // A read error behind a committed head is dev's reset lane: the fresh attempt's body is
        // published under the head the client already holds, metadata differences included.
        expect(replacement.cancelled).toBe(false);
        expect(text).toContain("resp_replacement");
        expect(text).not.toContain("resp_original");
      } else {
        // A clean pre-output EOF has to agree on the identity subset. This replacement differs
        // in `x-codex-turn-state`, so it is refused and the original head keeps its own stream.
        expect(replacement.cancelled).toBe(true);
        expect(text).not.toContain("resp_replacement");
        if (stream && !combo) {
          expect(text).toContain("resp_original");
          expect(response.headers.get("x-ratelimit-remaining-requests")).toBe("7");
        }
      }
    } finally {
      gate.resolve();
      await pending.then(response => response.body?.cancel().catch(() => undefined), () => undefined);
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  // Pre-head selection publishes a replacement's own status, so the existing 2xx refetch gate matters.
  test.each([true, false])("a failed pre-head replacement never replaces the original (stream=%s)", async stream => {
    let sends = 0;
    const replacement = { cancelled: false };
    globalThis.fetch = (async () => {
      sends++;
      if (sends === 1) return preludeThenEnd("reset", metadataHeaders("first", "first-id", "7"));
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new TextEncoder().encode(sseEvent("response.completed", {
          response: { id: "resp_replacement", status: "completed", output: [] },
        }))); controller.close(); },
        cancel() { replacement.cancelled = true; },
      }, { highWaterMark: 0 }), { status: 503, headers: metadataHeaders("second", "second-id", "6") });
    }) as typeof fetch;
    const response = await call(metadataBody(stream, false), {}, metadataConfig(false));
    const text = await response.text();
    expect(sends).toBe(2);
    expect(replacement.cancelled).toBe(true);
    expect(response.status).not.toBe(503);
    expect(text).not.toContain("resp_replacement");
    expect(response.headers.get("x-ratelimit-remaining-requests")).not.toBe("6");
  });

  test.each([true, false])("hardening: a pre-head replacement refusal publishes a sanitized HTTP error (stream=%s)", async stream => {
    let sends = 0;
    const code = "upstream_response_refused";
    globalThis.fetch = (async () => {
      sends++;
      if (sends === 1) return preludeThenEnd("eof", metadataHeaders("first", "first-id", "7"));
      return Response.json({ error: { code, message: "provider-private-detail" } }, {
        status: 503, headers: { "retry-after": "7", "x-ratelimit-remaining-requests": "0" },
      });
    }) as typeof fetch;
    const response = await call(metadataBody(stream, false), {}, metadataConfig(false));
    expect(sends).toBe(2); // The original and the single authorized replacement.
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.json()).toEqual({ error: {
      type: "upstream_error", code, message: REPLAY_REFUSAL_MESSAGE,
    } });
  });

  test("client abort ends pre-head selection although upstream cancellation never settles", async () => {
    let sends = 0;
    let sourceCancels = 0;
    const waiting = Promise.withResolvers<void>();
    globalThis.fetch = (async () => {
      sends++;
      return preludeThenEnd("reset", metadataHeaders("first", "first-id", "7"), waiting.resolve, new Promise<void>(() => {}), () => {
        sourceCancels++;
        return new Promise<void>(() => {});
      });
    }) as typeof fetch;
    releaseSpendHome = acquireOwnedSpendHome();
    const client = new AbortController();
    const pending = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", signal: client.signal,
      headers: { "content-type": "application/json", authorization: "Bearer fixture-forward-token" },
      body: JSON.stringify(metadataBody(true, false)),
    }), metadataConfig(false), { model: "", provider: "" });
    await waiting.promise;
    client.abort(new Error("client left"));
    const response = await pending;
    await response.body?.cancel().catch(() => undefined);
    expect(sends).toBe(1);
    expect(sourceCancels).toBe(1);
  });

  describe("buffered stall clock across reset selection", () => {
    const STALL_MS = 5_000;
    const stallConfig: OcxConfig = { ...config, stallTimeoutSec: STALL_MS / 1_000, providers: { openai: { ...provider, retryOnReset: {} } } };
    const created = sseEvent("response.created", { response: { id: "resp_original", status: "in_progress", output: [] } });
    const heartbeat = sseEvent("response.heartbeat", {});
    /** An upstream body that yields only what the test sends, at the fake time it sends it. */
    const scripted = () => {
      const queue: (string | Error)[] = [];
      let wake: (() => void) | undefined;
      let cancels = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (queue.length === 0) await new Promise<void>(resolve => { wake = resolve; });
          const next = queue.shift()!;
          if (typeof next === "string") controller.enqueue(new TextEncoder().encode(next));
          else controller.error(next);
        },
        cancel() { cancels++; },
      }, { highWaterMark: 0 });
      const push = (item: string | Error) => { queue.push(item); wake?.(); wake = undefined; };
      return { response: new Response(body, { headers: metadataHeaders("first", "first-id", "7") }), push, cancels: () => cancels };
    };
    const at = (ms: number, action: () => void) => { setTimeout(action, ms); };
    /** Step the fake clock until the buffered turn settles; real I/O runs between steps. */
    const settle = async (pending: Promise<Response>, from: () => number) => {
      let settled: Response | undefined;
      void pending.then(response => { settled = response; }, () => undefined);
      for (;;) {
        await flushMicrotasks();
        await new Promise<void>(resolve => setImmediate(resolve));
        await flushMicrotasks();
        if (settled) return { response: settled, elapsed: Date.now() - from(), text: await settled.text() };
        if (Date.now() - from() > 30_000) throw new Error("buffered turn never settled");
        jest.advanceTimersByTime(100);
      }
    };
    const withFakeClock = async (run: () => Promise<void>) => {
      jest.useFakeTimers();
      try { await run(); } finally { jest.clearAllTimers(); jest.useRealTimers(); }
    };

    test("a silent upstream stalls one budget after its head, not after selection", () => withFakeClock(async () => {
      const original = scripted();
      let sends = 0;
      let sentAt = 0;
      globalThis.fetch = (async () => { sends++; sentAt = Date.now(); return original.response; }) as typeof fetch;
      const { response, elapsed, text } = await settle(call(requestBody(false, false), {}, stallConfig), () => sentAt);
      expect(response.status).toBe(502);
      expect(text).toContain("stalled before completing");
      expect(elapsed).toBeGreaterThan(STALL_MS - 100);
      expect(elapsed).toBeLessThanOrEqual(STALL_MS);
      // A stall is not a reset: nothing is sent again, and the silent body is released.
      expect(sends).toBe(1);
      expect(original.cancels()).toBeGreaterThanOrEqual(1);
    }));

    test("a prelude held by selection anchors the clock at its read, not at its replay", () => withFakeClock(async () => {
      const original = scripted();
      let sends = 0;
      let sentAt = 0;
      globalThis.fetch = (async () => {
        sends++;
        sentAt = Date.now();
        at(1_000, () => original.push(created));
        return original.response;
      }) as typeof fetch;
      const { response, elapsed, text } = await settle(call(requestBody(false, false), {}, stallConfig), () => sentAt);
      expect(response.status).toBe(502);
      expect(text).toContain("stalled before completing");
      expect(elapsed).toBeGreaterThan(1_000 + STALL_MS - 100);
      expect(elapsed).toBeLessThanOrEqual(1_000 + STALL_MS);
      expect(sends).toBe(1);
    }));

    test.each([
      ["completes", 12_000, 200],
      ["goes silent", 8_000 + STALL_MS, 502],
    ] as const)("real upstream activity behind a held prelude keeps the turn alive until it %s", (ending, settlesAt, status) =>
      withFakeClock(async () => {
        const original = scripted();
        let sends = 0;
        let sentAt = 0;
        globalThis.fetch = (async () => {
          sends++;
          sentAt = Date.now();
          original.push(created);
          at(4_000, () => original.push(heartbeat));
          at(8_000, () => original.push(heartbeat));
          if (ending === "completes") {
            at(12_000, () => original.push(sseEvent("response.completed", {
              response: { id: "resp_live", status: "completed", model: "gpt-5.6-sol", output: [] },
            })));
          }
          return original.response;
        }) as typeof fetch;
        const { response, elapsed, text } = await settle(call(requestBody(false, false), {}, stallConfig), () => sentAt);
        expect(response.status).toBe(status);
        expect(elapsed).toBeGreaterThan(settlesAt - 100);
        expect(elapsed).toBeLessThanOrEqual(settlesAt);
        if (ending === "completes") expect(text).toContain("resp_live");
        else expect(text).toContain("stalled before completing");
        expect(sends).toBe(1);
      }));

    test.each([
      ["before the head is committed", 3_000],
      ["behind the committed original head", 7_000],
    ] as const)("a replacement selected %s runs on its own attempt clock", (_name, resetAt) => withFakeClock(async () => {
      const original = scripted();
      const replacement = scripted();
      let sends = 0;
      let sentAt = 0;
      globalThis.fetch = (async () => {
        sends++;
        if (sends > 1) return replacement.response;
        sentAt = Date.now();
        original.push(created);
        at(4_000, () => original.push(heartbeat));
        at(resetAt, () => original.push(Object.assign(new Error("fixture pre-output reset"), { code: "ECONNRESET" })));
        return original.response;
      }) as typeof fetch;
      const { response, elapsed, text } = await settle(call(requestBody(false, false), {}, stallConfig), () => sentAt);
      // The replacement arrived at the reset and never spoke: one budget from its own head.
      expect(response.status).toBe(502);
      expect(text).toContain("stalled before completing");
      expect(elapsed).toBeGreaterThan(resetAt + STALL_MS - 100);
      expect(elapsed).toBeLessThanOrEqual(resetAt + STALL_MS);
      // One replacement for the reset; its stall is final and its body is released.
      expect(sends).toBe(2);
      expect(replacement.cancels()).toBeGreaterThanOrEqual(1);
    }));

    test("the whole-turn ceiling counts the time selection held the head (#8343)", () => withFakeClock(async () => {
      const original = scripted();
      let sends = 0;
      let sentAt = 0;
      globalThis.fetch = (async () => {
        sends++;
        sentAt = Date.now();
        original.push(created);
        // Real upstream activity inside every stall budget, for longer than the whole-turn ceiling.
        const beat = () => { original.push(heartbeat); setTimeout(beat, 4_000); };
        setTimeout(beat, 4_000);
        return original.response;
      }) as typeof fetch;
      // settle() gives up after 30 s of fake time; this turn has to reach its 15-minute ceiling.
      const turn: { response?: Response } = {};
      void call(requestBody(false, false), {}, stallConfig).then(response => { turn.response = response; }, () => undefined);
      for (;;) {
        await flushMicrotasks();
        await new Promise<void>(resolve => setImmediate(resolve));
        await flushMicrotasks();
        if (turn.response) break;
        if (sentAt > 0 && Date.now() - sentAt > BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS + 30_000) throw new Error("buffered turn outlived its ceiling");
        jest.advanceTimersByTime(1_000);
      }
      const elapsed = Date.now() - sentAt;
      expect(turn.response.status).toBe(502);
      // Selection held the head for one stall budget before the collector started; the ceiling
      // still ends the turn one total timeout after the head arrived, not after that wait.
      expect(elapsed).toBeGreaterThan(BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS - 1_000);
      expect(elapsed).toBeLessThanOrEqual(BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS + 1_000);
      expect(sends).toBe(1);
    }));
  });

  for (const ending of ["eof", "read-error"] as const) {
    test(`native streaming preserves lifecycle snapshot output after ${ending}`, async () => {
      let sends = 0;
      globalThis.fetch = (async () => {
        sends++;
        const frame = new TextEncoder().encode(sseEvent("response.created", {
          response: { id: "original", output: [], output_text: "already produced" },
        }));
        if (sends > 1) return new Response(sseEvent("response.completed", { response: { id: "replacement" } }), {
          headers: { "content-type": "text/event-stream" },
        });
        let sent = false;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) { sent = true; controller.enqueue(frame); }
            else if (ending === "eof") controller.close();
            else controller.error(new Error("upstream reset"));
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      const resetConfig: OcxConfig = { ...config, providers: { openai: { ...provider, retryOnReset: {} } } };
      const response = await call(requestBody(true, false), {}, resetConfig);
      const body = await response.text();
      expect(sends).toBe(1);
      expect(body).toContain("already produced");
      expect(body).not.toContain("replacement");
    });
  }

  for (const ending of ["eof", "read-error"] as const) {
    test(`native streaming never resends replay-unsafe heartbeat after ${ending}`, async () => {
      let sends = 0;
      globalThis.fetch = (async () => {
        sends++;
        const frame = new TextEncoder().encode(sseEvent("response.heartbeat", { replayUnsafe: true }));
        if (sends > 1) return new Response(sseEvent("response.completed", { response: { id: "replacement" } }), {
          headers: { "content-type": "text/event-stream" },
        });
        let sent = false;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) { sent = true; controller.enqueue(frame); }
            else if (ending === "eof") controller.close();
            else controller.error(new Error("upstream reset"));
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      const resetConfig: OcxConfig = { ...config, providers: { openai: { ...provider, retryOnReset: {} } } };
      const response = await call(requestBody(true, false), {}, resetConfig);
      const body = await response.text();
      expect(sends).toBe(1);
      expect(body).toContain('"replayUnsafe":true');
      expect(body).not.toContain("replacement");
    });
  }

  test.each([
    ["clean EOF", sseEvent("response.created", { response: { id: "resp_eof", status: "in_progress", output: [] } })],
    ["malformed payload", [
      "data: {not-json}\n\n",
      sseEvent("response.completed", { response: { id: "resp_bad", status: "completed", output: [] } }),
    ].join("")],
  ])("fails closed on %s instead of returning partial HTTP 200 JSON", async (_name, body) => {
    let outbound: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const terminals: string[] = [];

    const response = await call(requestBody(false, false), {
      onNativePassthroughTerminal: status => terminals.push(status),
    });
    const error = await response.json() as { error?: { type?: string; message?: string } };

    expect(outbound?.stream).toBe(true);
    expect(outbound?.store).toBe(false);
    expect(response.status).toBe(502);
    expect(error.error?.type).toBe("server_error");
    expect(error.error?.message).toContain("valid terminal response");
    expect(terminals).toEqual(["failed"]);
  });

  test("client abort returns 499 without terminal or completion effects", async () => {
    const abort = new AbortController();
    let cancelled = 0;
    globalThis.fetch = (async () => {
      setTimeout(() => abort.abort(new Error("fixture client gone")), 0);
      return new Response(new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => {}),
        cancel: () => { cancelled += 1; },
      }), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const terminals: string[] = [];
    const completedModels: string[] = [];
    let nativeCancels = 0;

    const response = await call(requestBody(false, false), {
      abortSignal: abort.signal,
      onNativePassthroughTerminal: status => terminals.push(status),
      onResponseComplete: model => completedModels.push(model),
      onNativePassthroughCancel: () => { nativeCancels += 1; },
    });

    expect(response.status).toBe(499);
    expect(terminals).toEqual([]);
    expect(completedModels).toEqual([]);
    expect(nativeCancels).toBe(1);
    expect(cancelled).toBe(1);
  });

  test("client abort during deferred replay yields returns 499 without publishing completion", async () => {
    const abort = new AbortController();
    const item = {
      type: "message", id: "msg_disconnect", status: "completed", role: "assistant",
      content: [{ type: "output_text", text: "done", annotations: [] }],
    };
    const transcript = [
      ...Array.from({ length: 14_000 }, () => sseEvent("response.output_text.delta", {
        output_index: 0, item_id: "msg_disconnect", delta: "x",
      })),
      sseEvent("response.output_item.done", { output_index: 0, item }),
      sseEvent("response.completed", { response: {
        id: "resp_disconnected", status: "completed", model: "gpt-5.6-sol", output: [item],
      } }),
    ].join("");
    expect(new TextEncoder().encode(transcript).byteLength).toBeGreaterThan(1024 * 1024);
    globalThis.fetch = (async () => new Response(transcript, {
      headers: { "content-type": "text/event-stream" },
    })) as typeof fetch;
    const terminals: string[] = [];
    const completedModels: string[] = [];
    let nativeCancels = 0;
    let firstOutputs = 0;

    const response = await call(requestBody(false, true), {
      abortSignal: abort.signal,
      onFirstOutput: () => {
        firstOutputs += 1;
        abort.abort(new Error("fixture client gone"));
      },
      onNativePassthroughTerminal: status => terminals.push(status),
      onResponseComplete: model => completedModels.push(model),
      onNativePassthroughCancel: () => { nativeCancels += 1; },
    });

    expect(firstOutputs).toBe(1);
    expect(abort.signal.aborted).toBe(true);
    expect(response.status).toBe(499);
    expect(terminals).toEqual([]);
    expect(completedModels).toEqual([]);
    expect(nativeCancels).toBe(1);
  });

  test.each(["darwin", "win32"] as const)("redacts selected bearer in synthetic %s streaming failure", async platform => {
    setRelayPlatformForTests(platform);
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error("reset after fixture-forward-token")); },
    }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const response = await call(requestBody(true, false));
    const text = await response.text();
    expect(text).toContain("response.failed");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain("fixture-forward-token");
  });

  test("canonical buffered serving-state commit is ordered after both validations", () => {
    const source = readFileSync(repoPath("src/server/responses/passthrough-delivery.ts"), "utf8");
    const branch = source.indexOf("if (canonicalBufferedJson) {");
    const rawValidation = source.indexOf("if (!raw.ok)", branch);
    const clientValidation = source.indexOf("if (!client.ok)", rawValidation);
    const deferredCommit = source.indexOf("commitReasoningReplayServingRoute(nativeExchange.request.headers);", clientValidation);
    const finalAbortCheck = source.lastIndexOf("if (signal.aborted) return cancelAfterValidation();", deferredCommit);
    expect(branch).toBeGreaterThan(-1);
    expect(rawValidation).toBeGreaterThan(branch);
    expect(clientValidation).toBeGreaterThan(rawValidation);
    expect(deferredCommit).toBeGreaterThan(clientValidation);
    expect(finalAbortCheck).toBeGreaterThan(source.indexOf("effectInspector.finish();", clientValidation));
    expect(deferredCommit).toBeGreaterThan(finalAbortCheck);
    expect(source.slice(branch, deferredCommit)).not.toContain("commitReasoningReplayServingRoute(");
  });

  test("leaves stream:true callers on the SSE relay", async () => {
    let outbound: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(sseEvent("response.completed", {
        response: { id: "resp_stream", status: "completed", model: "gpt-5.6-sol", output: [] },
      }), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const response = await call(requestBody(true, false));
    expect(outbound?.stream).toBe(true);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await response.text()).toContain("response.completed");
  });

  test.each([
    ["read error", () => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseEvent("response.created", {
          response: { id: "resp_read", status: "in_progress", output: [] },
        })));
        controller.error(new Error("fixture reset"));
      },
    })],
    ["oversized frame", () => new Response(
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "x".repeat(4 * 1024 * 1024) })}\n\n`,
    ).body!],
  ])("bounded collector rejects a %s before terminal publication", async (_name, source) => {
    const upstream = new AbortController();
    const result = await collectBufferedResponsesSse(source(), upstream);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe(_name === "oversized frame" ? "oversized" : "read_error");
  });

  test("bounded collector applies its first-byte deadline to a silent SSE body", async () => {
    const source = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) });
    const result = await collectBufferedResponsesSse(source, new AbortController(), {
      read: { firstByteTimeoutMs: 5, inactivityTimeoutMs: 5, totalTimeoutMs: 20 },
    });
    expect(result).toMatchObject({ ok: false, kind: "timeout" });
  });

  test("disabled stall budget falls back to the independent buffered-turn ceiling", async () => {
    const startedAt = 1_000;
    expect(bufferedResponsesReadOptions(0, BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS, startedAt)).toEqual({
      deadlineAt: startedAt + BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
      firstByteTimeoutMs: BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
      inactivityTimeoutMs: BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
      totalTimeoutMs: BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
    });
    expect(bufferedResponsesReadOptions(2_500, BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS, startedAt)).toEqual({
      deadlineAt: startedAt + BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
      firstByteTimeoutMs: 2_500,
      inactivityTimeoutMs: 2_500,
      totalTimeoutMs: BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
    });

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(sseEvent("response.completed", {
            response: { id: "resp_delayed", status: "completed", output: [] },
          })));
          controller.close();
        }, 10);
      },
    });
    const result = await collectBufferedResponsesSse(body, new AbortController(), {
      read: bufferedResponsesReadOptions(0, 100),
    });
    expect(result).toMatchObject({ ok: true, terminal: { status: "completed" } });

    // A later validation pass must inherit the original absolute deadline instead of receiving
    // a fresh totalTimeoutMs window merely because it constructed a new collector.
    const expiredSharedRead = bufferedResponsesReadOptions(0, 100, Date.now() - 200);
    const expired = await collectBufferedResponsesSse(
      new Response(sseEvent("response.completed", {
        response: { id: "resp_too_late", status: "completed", output: [] },
      })).body!,
      new AbortController(),
      { read: expiredSharedRead },
    );
    expect(expired).toMatchObject({ ok: false, kind: "timeout" });
  });

  test("bare upstream refusal keeps its message, code, and non-retryable status", async () => {
    globalThis.fetch = (async () => new Response(sseEvent("error", {
      error: {
        type: "invalid_request_error",
        code: "invalid_prompt",
        message: "The upstream rejected this prompt. Please try again in 120s.",
      },
    }), { headers: { "content-type": "text/event-stream", "retry-after": "120" } })) as typeof fetch;
    const terminals: string[] = [];

    const response = await call(requestBody(false, false), {
      onNativePassthroughTerminal: status => terminals.push(status),
    });

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.json()).toEqual({
      error: {
        type: "invalid_request_error",
        code: "invalid_prompt",
        message: "The upstream rejected this prompt. Please try again in 120s.",
      },
      retryable: false,
    });
    expect(terminals).toEqual(["failed"]);
  });

  test("bare non-refusal error copy cannot relabel a transport failure or account outcome", async () => {
    globalThis.fetch = (async () => new Response(sseEvent("error", {
      error: {
        type: "upstream_error",
        code: "upstream_reset",
        message: "invalid api key while forwarding the upstream reset",
      },
    }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const terminals: string[] = [];

    const response = await call(requestBody(false, false), {
      onNativePassthroughTerminal: status => terminals.push(status),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: {
        type: "upstream_error",
        code: "upstream_server_error",
        message: "invalid api key while forwarding the upstream reset",
      },
    });
    expect(terminals).toEqual(["failed"]);
  });

  test("bare structured rate-limit error preserves its authoritative family", async () => {
    globalThis.fetch = (async () => new Response(sseEvent("error", {
      code: "rate_limit_exceeded",
      message: "Rate limit exceeded.",
    }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const terminals: string[] = [];

    const response = await call(requestBody(false, false), {
      onNativePassthroughTerminal: status => terminals.push(status),
    });

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: "Rate limit exceeded.",
      },
    });
    expect(terminals).toEqual(["failed"]);
  });

  test("bare structured overload keeps its server class and 503 status", async () => {
    globalThis.fetch = (async () => new Response(sseEvent("error", {
      error: {
        type: "server_error",
        code: "server_is_overloaded",
        message: "The upstream is overloaded.",
      },
    }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;

    const response = await call(requestBody(false, false));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        type: "server_error",
        code: "server_is_overloaded",
        message: "The upstream is overloaded.",
      },
    });
  });

  test("incomplete terminals retain already-finished output items and terminal usage", () => {
    const partial = {
      type: "message", id: "msg_partial", status: "incomplete", role: "assistant",
      content: [{ type: "output_text", text: "partial", annotations: [] }],
    };
    const inspected = inspectBufferedResponsesTerminal([
      sseEvent("response.output_item.done", { output_index: 0, item: partial }),
      sseEvent("response.incomplete", { response: {
        id: "resp_partial",
        status: "incomplete",
        output: [],
        incomplete_details: { reason: "max_output_tokens" },
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
      } }),
    ].join(""));
    expect(inspected).toEqual({
      ok: true,
      terminal: {
        status: "incomplete",
        response: {
          id: "resp_partial",
          status: "incomplete",
          output: [partial],
          incomplete_details: { reason: "max_output_tokens" },
          usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        },
      },
    });
  });

  test("comment-only SSE heartbeats do not taint a valid terminal", () => {
    const inspected = inspectBufferedResponsesTerminal([
      ": upstream heartbeat\n\n",
      sseEvent("response.completed", {
        response: { id: "resp_heartbeat", status: "completed", output: [] },
      }),
    ].join(""));
    expect(inspected).toEqual({
      ok: true,
      terminal: {
        status: "completed",
        response: { id: "resp_heartbeat", status: "completed", output: [] },
      },
    });
  });

  test("merges a partial nonempty terminal with later done items without loss", () => {
    const first = { type: "message", id: "msg_0", status: "completed", role: "assistant", content: [] };
    const second = { type: "function_call", id: "fc_1", status: "completed", call_id: "call_1", name: "lookup", arguments: "{}" };
    const inspected = inspectBufferedResponsesTerminal([
      sseEvent("response.output_item.done", { output_index: 1, item: second }),
      sseEvent("response.completed", { response: {
        id: "resp_merge", status: "completed", output: [first],
      } }),
    ].join(""));
    expect(inspected).toMatchObject({ ok: true, terminal: { response: { output: [first, second] } } });
  });

  test("merges an identity-matched sparse terminal item without shifting output indices", () => {
    const first = { type: "reasoning", id: "rs_0", summary: [] };
    const second = { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [] };
    const inspected = inspectBufferedResponsesTerminal([
      sseEvent("response.output_item.done", { output_index: 0, item: first }),
      sseEvent("response.output_item.done", { output_index: 1, item: second }),
      sseEvent("response.completed", { response: {
        id: "resp_sparse", status: "completed", output: [second],
      } }),
    ].join(""));
    expect(inspected).toMatchObject({ ok: true, terminal: { response: { output: [first, second] } } });
  });

  test("rejects contradictory duplicate done events for one output index", () => {
    const first = { type: "message", id: "msg_a", status: "completed", role: "assistant", content: [] };
    const conflicting = { ...first, id: "msg_b" };
    expect(inspectBufferedResponsesTerminal([
      sseEvent("response.output_item.done", { output_index: 0, item: first }),
      sseEvent("response.output_item.done", { output_index: 0, item: conflicting }),
      sseEvent("response.completed", { response: { id: "resp_duplicate", status: "completed", output: [] } }),
    ].join(""))).toMatchObject({ ok: false, kind: "malformed" });
  });

  test("out-of-order done items are sorted when their indices are contiguous", () => {
    const zero = { type: "message", id: "msg_0", status: "completed", role: "assistant", content: [] };
    const one = { type: "reasoning", id: "rs_1", summary: [] };
    const inspected = inspectBufferedResponsesTerminal([
      sseEvent("response.output_item.done", { output_index: 1, item: one }),
      sseEvent("response.output_item.done", { output_index: 0, item: zero }),
      sseEvent("response.completed", { response: { id: "resp_order", status: "completed", output: [] } }),
    ].join(""));
    expect(inspected).toMatchObject({ ok: true, terminal: { response: { output: [zero, one] } } });
  });

  test.each([
    ["index gap", sseEvent("response.output_item.done", {
      output_index: 1,
      item: { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [] },
    })],
    ["configured item cap", sseEvent("response.output_item.done", {
      output_index: 10_000,
      item: { type: "message", id: "msg_cap", status: "completed", role: "assistant", content: [] },
    })],
  ])("fails closed when reconstruction is tainted by %s", (_name, itemFrame) => {
    const inspected = inspectBufferedResponsesTerminal(itemFrame + sseEvent("response.completed", {
      response: { id: "resp_tainted", status: "completed", output: [] },
    }));
    expect(inspected).toMatchObject({ ok: false, kind: "malformed" });
  });

  test("rejects a terminal whose response status disagrees with its event", () => {
    expect(inspectBufferedResponsesTerminal(sseEvent("response.completed", {
      response: { id: "resp_mismatch", status: "incomplete", output: [] },
    }))).toMatchObject({ ok: false, kind: "malformed" });
  });

  test("derives a missing response status from the terminal event", () => {
    expect(inspectBufferedResponsesTerminal(sseEvent("response.failed", {
      response: { id: "resp_failed", error: { code: "tool_not_allowed", message: "blocked" } },
    }))).toMatchObject({
      ok: true,
      terminal: { status: "failed", response: { status: "failed", output: [] } },
    });
  });

  test.each(["response.output_text.delta", "response.function_call_arguments.delta"])(
    "rejects sparse completion after %s without output_item.done",
    type => {
      const delta = type === "response.output_text.delta"
        ? { output_index: 0, item_id: "msg_0", delta: "partial" }
        : { output_index: 0, item_id: "fc_0", call_id: "call_0", delta: "{\"q\":" };
      expect(inspectBufferedResponsesTerminal([
        sseEvent(type, delta),
        sseEvent("response.completed", { response: { id: "resp_open", status: "completed", output: [] } }),
      ].join(""))).toMatchObject({ ok: false, kind: "malformed" });
    },
  );

  test("an authoritative terminal item covers an index whose delta had no done event", () => {
    const item = {
      type: "message", id: "msg_terminal", status: "completed", role: "assistant",
      content: [{ type: "output_text", text: "whole", annotations: [] }],
    };
    expect(inspectBufferedResponsesTerminal([
      sseEvent("response.output_text.delta", { output_index: 0, item_id: "msg_terminal", delta: "whole" }),
      sseEvent("response.completed", { response: { id: "resp_covered", status: "completed", output: [item] } }),
    ].join(""))).toMatchObject({ ok: true, terminal: { response: { output: [item] } } });
  });

  test("aggregate input budget rejects one large multi-frame network chunk before terminal", async () => {
    const body = new Response(": keepalive\n\n".repeat(200)).body!;
    const result = await collectBufferedResponsesSse(body, new AbortController(), {
      read: { maxBytes: 1024, firstByteTimeoutMs: 100, inactivityTimeoutMs: 100, totalTimeoutMs: 100 },
    });
    expect(result).toMatchObject({ ok: false, kind: "oversized" });
  });

  test("aggregate frame budget rejects tiny-event amplification across reader chunks", async () => {
    const bytes = new TextEncoder().encode(": heartbeat\n\n".repeat(4)
      + sseEvent("response.completed", { response: { id: "resp_late", status: "completed", output: [] } }));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 28));
        controller.enqueue(bytes.subarray(28));
        controller.close();
      },
    });
    const result = await collectBufferedResponsesSse(body, new AbortController(), {
      read: { maxFrames: 3, firstByteTimeoutMs: 100, inactivityTimeoutMs: 100, totalTimeoutMs: 100 },
    });
    expect(result).toMatchObject({ ok: false, kind: "oversized" });
  });
});
