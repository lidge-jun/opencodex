import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { getDefaultConfig } from "../../src/config";
import { handleResponses } from "../../src/server/responses";
import { shouldAttemptOpaqueBlobRecovery } from "../../src/server/responses/core-opaque-recovery";
import { runWithCompactionRecovery } from "../../src/server/responses/compaction-recovery";
import { OPAQUE_COMPACTION_NOTE } from "../../src/responses/compaction";
import { markCodexAccountCooldownResponse, isCodexAccountCooldownResponse } from "../../src/codex/account-cooldown-response";
import { markProxyError, markProxyQuotaExhaustion, proxyErrorPresentation, proxyErrorCode } from "../../src/lib/client-error-body";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import {
  isNonReplayableResponse,
  markResponseNonReplayable,
  REPLAY_REFUSAL_NO_RETRY_HEADER,
  REPLAY_REFUSAL_NO_RETRY_VALUE,
} from "../../src/lib/upstream-retry";
import type { AdapterEvent, OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const originalFetch = globalThis.fetch;
let releaseSpend: (() => void) | undefined;
let restoreAnthropicFactory: (() => void) | undefined;

function baseConfig(patch: Partial<OcxConfig> = {}): OcxConfig {
  return {
    ...getDefaultConfig(),
    defaultProvider: "openai-apikey",
    providers: {
      "anthropic-apikey": {
        adapter: "anthropic",
        authMode: "key",
        apiKey: "fixture-anthropic-key",
      },
      "openai-apikey": {
        adapter: "openai-responses",
        authMode: "key",
        apiKey: "fixture-openai-key",
      },
    },
    ...patch,
  };
}

function turnMetadata(overrides: Record<string, unknown> = {}): string {
  const baseCompaction = {
    trigger: "auto",
    reason: "model_downshift",
    implementation: "responses_compaction_v2",
    phase: "pre_turn",
    strategy: "memento",
  };
  const { compaction, ...rest } = overrides;
  return JSON.stringify({
    request_kind: "compaction",
    thread_id: "thr_9543_fixture",
    turn_id: "turn_9543_fixture",
    compaction: compaction === undefined
      ? baseCompaction
      : compaction,
    ...rest,
  });
}

function compactionBody(model = "anthropic-apikey/claude-sonnet-5-5", extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model,
    stream: false,
    store: false,
    input: [
      { type: "message", role: "user", content: "Long thread context before switching models." },
      { type: "message", role: "assistant", content: "Understood." },
      { type: "compaction_trigger" },
    ],
    ...extra,
  };
}

let sessionCounter = 0;

function makeRequest(
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      session_id: `sess_9543_${++sessionCounter}`,
      ...headers,
    },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  releaseSpend = acquireOwnedSpendHome();
  globalThis.fetch = (async () => {
    throw new Error("Unexpected network request in pre-turn compaction test");
  }) as typeof fetch;
});

afterEach(() => {
  restoreAnthropicFactory?.();
  restoreAnthropicFactory = undefined;
  releaseSpend?.();
  releaseSpend = undefined;
  globalThis.fetch = originalFetch;
});

describe("Responses V2 pre-turn compaction HTTP 429 fallback (#9543)", () => {
  test("omits Retry-After on pre-output 429 during model_downshift so Codex falls back to the newly selected model", async () => {
    const outboundModels: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const sent = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      outboundModels.push(`${url}#${sent.model ?? ""}`);
      if (url.startsWith("https://api.anthropic.com/")) {
        return new Response(
          JSON.stringify({
            type: "error",
            error: { type: "rate_limit_error", message: "Rate limit exceeded for Anthropic route." },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "13828",
            },
          },
        );
      }
      if (url.startsWith("https://api.openai.com/")) {
        return Response.json({
          id: "resp_gpt_compact_ok",
          object: "response",
          status: "completed",
          model: sent.model ?? "gpt-6.2-sol",
          output: [{ type: "compaction", id: "cmp_gpt_ok", encrypted_content: "native-gpt-blob" }],
        });
      }
      throw new Error(`Unexpected upstream URL: ${url}`);
    }) as typeof fetch;

    const config = baseConfig();
    const meta = turnMetadata();
    const log1: RequestLogContext = { model: "", provider: "" };
    const first = await handleResponses(
      makeRequest(compactionBody("anthropic-apikey/claude-sonnet-5-5"), { "x-codex-turn-metadata": meta }),
      config,
      log1,
    );

    expect(first.status).toBe(429);
    // Omitting Retry-After prevents Codex's ServerDirected retry loop from sleeping 3h50m
    // on the previous model and lets compact_remote_v2_installation fall back immediately.
    expect(first.headers.get("retry-after")).toBeNull();
    expect(first.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBeNull();
    expect(isNonReplayableResponse(first)).toBe(false);
    const firstBody = await first.json() as { error?: { message?: string } };
    expect(firstBody.error?.message).toContain("429");

    // Codex immediately retries compaction with the newly selected model (gpt-6.2-sol).
    const log2: RequestLogContext = { model: "", provider: "" };
    const second = await handleResponses(
      makeRequest(compactionBody("openai-apikey/gpt-6.2-sol"), { "x-codex-turn-metadata": meta }),
      config,
      log2,
    );
    expect(second.status).toBe(200);
    const secondBody = await second.json() as { status?: string; output?: Array<{ type?: string }> };
    expect(secondBody.status).toBe("completed");
    expect(secondBody.output?.[0]?.type).toBe("compaction");
    expect(outboundModels).toEqual([
      "https://api.anthropic.com/v1/messages#claude-sonnet-5-5",
      "https://api.openai.com/v1/responses#gpt-6.2-sol",
    ]);
  });

  test("omits Retry-After on comp_hash_changed pre-turn V2 compaction 429 and on WebSocket frame metadata", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: "Rate limited" },
      }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "3600" } },
    )) as typeof fetch;

    const config = baseConfig();
    const hashChangedMeta = turnMetadata({
      compaction: {
        trigger: "auto",
        reason: "comp_hash_changed",
        implementation: "responses_compaction_v2",
        phase: "pre_turn",
      },
    });
    const httpRes = await handleResponses(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": hashChangedMeta }),
      config,
      { model: "", provider: "" },
    );
    expect(httpRes.status).toBe(429);
    expect(httpRes.headers.get("retry-after")).toBeNull();

    // WebSocket reads per-frame client_metadata only; handshake header alone must not trigger.
    const wsFrameRes = await handleResponses(
      makeRequest(compactionBody("anthropic-apikey/claude-sonnet-5-5", {
        client_metadata: { "x-codex-turn-metadata": hashChangedMeta },
      })),
      config,
      { model: "", provider: "" },
      { inboundTransport: "websocket" },
    );
    expect(wsFrameRes.status).toBe(429);
    expect(wsFrameRes.headers.get("retry-after")).toBeNull();

    const wsStaleHeaderRes = await handleResponses(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": hashChangedMeta }),
      config,
      { model: "", provider: "" },
      { inboundTransport: "websocket" },
    );
    expect(wsStaleHeaderRes.status).toBe(429);
    expect(wsStaleHeaderRes.headers.get("retry-after")).toBe("3600");
  });

  test("healthy previous model retains its normal compaction path", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({
        id: "msg_ok",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "Compacted summary from previous model." }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 8 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

    const res = await handleResponses(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": turnMetadata() }),
      baseConfig(),
      { model: "", provider: "" },
    );
    expect(res.status).toBe(200);
    const json = await res.json() as { status?: string; output?: Array<{ type?: string; encrypted_content?: string }> };
    expect(json.status).toBe("completed");
    expect(json.output?.[0]?.type).toBe("compaction");
    expect(json.output?.[0]?.encrypted_content?.startsWith("ocx1:")).toBe(true);
  });

  test("preserves Retry-After when partial output or replay-unsafe heartbeat was observed before 429", async () => {
    const config = baseConfig();
    const meta = turnMetadata();
    for (const badEvent of [
      { type: "text_delta", text: "partial summary" } satisfies AdapterEvent,
      { type: "heartbeat", replayUnsafe: true } satisfies AdapterEvent,
    ]) {
      const req = makeRequest(compactionBody(), { "x-codex-turn-metadata": meta });
      const res = await runWithCompactionRecovery(
        req,
        config,
        { model: "claude-sonnet-5-5", provider: "anthropic" },
        { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
        async (_r, _c, _l, opts) => {
          opts.onRequestBodyParsed?.(compactionBody());
          opts.onCompactionRecoveryAdapterEvent?.(badEvent);
          return new Response(
            JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Rate limited" } }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
          );
        },
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("13828");
    }
  });

  test("preserves non-replayable, ambiguous, and terminal 429 refusals unchanged", async () => {
    const config = baseConfig();
    const meta = turnMetadata();
    const cases: Array<{ label: string; make: () => Response; expectedRetryAfter: string | null }> = [
      {
        label: "marked non-replayable",
        make: () => {
          const r = new Response(
            JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Ambiguous" } }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
          );
          markResponseNonReplayable(r);
          return r;
        },
        expectedRetryAfter: "120",
      },
      {
        label: "explicit x-should-retry: false",
        make: () => new Response(
          JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "No retry" } }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "120",
              [REPLAY_REFUSAL_NO_RETRY_HEADER]: REPLAY_REFUSAL_NO_RETRY_VALUE,
            },
          },
        ),
        expectedRetryAfter: "120",
      },
      {
        label: "terminal spend limit exceeded",
        make: () => new Response(
          JSON.stringify({ error: { type: "rate_limit_error", code: "api_key_spend_limit_exceeded", message: "Spend limit" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
        ),
        expectedRetryAfter: "120",
      },
      {
        label: "explicit retryable: false body",
        make: () => new Response(
          JSON.stringify({ retryable: false, error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Non-retryable" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
        ),
        expectedRetryAfter: "120",
      },
      {
        label: "nested response.error insufficient_quota envelope",
        make: () => new Response(
          JSON.stringify({ response: { error: { type: "insufficient_quota", code: "insufficient_quota", message: "quota" } } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
        ),
        expectedRetryAfter: "120",
      },
      {
        label: "nested last_error credit_balance_exhausted envelope",
        make: () => new Response(
          JSON.stringify({ last_error: { type: "billing_error", code: "credit_balance_exhausted", message: "No credits" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
        ),
        expectedRetryAfter: "120",
      },
      {
        label: "nested response.error generic rate_limit_exceeded stays eligible",
        make: () => new Response(
          JSON.stringify({ response: { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Busy" } } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
        ),
        expectedRetryAfter: null,
      },
    ];

    for (const item of cases) {
      const res = await runWithCompactionRecovery(
        makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
        config,
        { model: "claude-sonnet-5-5", provider: "anthropic" },
        { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
        async (_r, _c, _l, opts) => {
          opts.onRequestBodyParsed?.(compactionBody());
          return item.make();
        },
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe(item.expectedRetryAfter);
    }
  });

  test("respects fallback policy boundaries (global, provider, route, device, and callerPolicy)", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
    )) as typeof fetch;

    const meta = turnMetadata();
    const deniedConfigs: Array<{
      label: string;
      config: OcxConfig;
      admission?: Parameters<typeof handleResponses>[3];
    }> = [
      { label: "global provider=false", config: baseConfig({ fallback: { provider: false } }) },
      { label: "global model=false", config: baseConfig({ fallback: { model: false } }) },
      { label: "provider anthropic-apikey provider=false", config: baseConfig({ fallback: { providers: { "anthropic-apikey": { provider: false } } } }) },
      { label: "route anthropic-apikey/claude-sonnet-5-5 model=false", config: baseConfig({ fallback: { routes: { "anthropic-apikey/claude-sonnet-5-5": { model: false } } } }) },
      {
        label: "device key-1 provider=false",
        config: baseConfig({ fallback: { devices: { "key-1": { provider: false } } } }),
        admission: { admission: { kind: "configured", keyId: "key-1", contextPrincipalId: "p1" } },
      },
      {
        label: "callerPolicy provider=false",
        config: baseConfig(),
        admission: {
          admission: {
            kind: "loopback",
            callerPolicy: {
              fallbackPolicies: [{ config: { fallback: { provider: false } }, deviceIds: [] }],
            },
          },
        },
      },
    ];

    for (const entry of deniedConfigs) {
      const res = await handleResponses(
        makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
        entry.config,
        { model: "", provider: "" },
        entry.admission,
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("13828");
    }
  });

  test("preserves Retry-After for non-downshift compactions, ordinary turns, malformed/disagreeing metadata, and compactionRouting overrides", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
    )) as typeof fetch;

    const config = baseConfig();
    const cases: Array<{ label: string; body: Record<string, unknown>; headers: Record<string, string>; cfg?: OcxConfig }> = [
      {
        label: "context_limit auto compaction (same model)",
        body: compactionBody(),
        headers: {
          "x-codex-turn-metadata": turnMetadata({
            compaction: { trigger: "auto", reason: "context_limit", implementation: "responses_compaction_v2", phase: "pre_turn" },
          }),
        },
      },
      {
        label: "manual standalone compaction",
        body: compactionBody(),
        headers: {
          "x-codex-turn-metadata": turnMetadata({
            compaction: { trigger: "manual", reason: "user_requested", implementation: "responses_compaction_v2", phase: "standalone_turn" },
          }),
        },
      },
      {
        label: "mid_turn compaction",
        body: compactionBody(),
        headers: {
          "x-codex-turn-metadata": turnMetadata({
            compaction: { trigger: "auto", reason: "model_downshift", implementation: "responses_compaction_v2", phase: "mid_turn" },
          }),
        },
      },
      {
        label: "ordinary turn without compaction_trigger",
        body: { model: "anthropic-apikey/claude-sonnet-5-5", stream: false, store: false, input: [{ type: "message", role: "user", content: "hi" }] },
        headers: { "x-codex-turn-metadata": turnMetadata() },
      },
      {
        label: "disagreeing header vs client_metadata",
        body: compactionBody("anthropic-apikey/claude-sonnet-5-5", {
          client_metadata: {
            "x-codex-turn-metadata": turnMetadata({
              compaction: { trigger: "auto", reason: "context_limit", implementation: "responses_compaction_v2", phase: "pre_turn" },
            }),
          },
        }),
        headers: { "x-codex-turn-metadata": turnMetadata() },
      },
      {
        label: "malformed metadata JSON",
        body: compactionBody(),
        headers: { "x-codex-turn-metadata": "{not-json" },
      },
      {
        label: "explicit compactionRouting override active for auto",
        body: compactionBody(),
        headers: { "x-codex-turn-metadata": turnMetadata() },
        cfg: baseConfig({
          compactionRouting: { model: "anthropic-apikey/claude-sonnet-5-5", triggers: ["auto"] },
        }),
      },
    ];

    for (const item of cases) {
      const res = await handleResponses(
        makeRequest(item.body, item.headers),
        item.cfg ?? config,
        { model: "", provider: "" },
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("13828");
    }
  });

  test("handles early transport-level 429 before route observer runs and still enforces provider fallback policy", async () => {
    const meta = turnMetadata();
    const early429 = () => new Response(
      JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "All accounts cooled" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
    );

    const allowedRes = await runWithCompactionRecovery(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
      baseConfig(),
      { model: "", provider: "" },
      { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
      async (_r, _c, _l, opts) => {
        opts.onRequestBodyParsed?.(compactionBody());
        return early429();
      },
    );
    expect(allowedRes.status).toBe(429);
    expect(allowedRes.headers.get("retry-after")).toBeNull();

    const deniedRes = await runWithCompactionRecovery(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
      baseConfig({ fallback: { providers: { "anthropic-apikey": { provider: false } } } }),
      { model: "", provider: "" },
      { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
      async (_r, _c, _l, opts) => {
        opts.onRequestBodyParsed?.(compactionBody());
        return early429();
      },
    );
    expect(deniedRes.status).toBe(429);
    expect(deniedRes.headers.get("retry-after")).toBe("13828");
  });

  test("still omits Retry-After on pre-turn 429 when compactionRecovery is enabled, while keeping compactionRouting override closed", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
    )) as typeof fetch;

    const meta = turnMetadata();
    const withRecovery = baseConfig({
      compactionRecovery: { enabled: true, model: "openai-apikey/gpt-6.2-sol" },
    });
    const res1 = await handleResponses(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
      withRecovery,
      { model: "", provider: "" },
    );
    expect(res1.status).toBe(429);
    expect(res1.headers.get("retry-after")).toBeNull();

    const withRecoveryAndRouting = baseConfig({
      compactionRecovery: { enabled: true, model: "openai-apikey/gpt-6.2-sol" },
      compactionRouting: { model: "anthropic-apikey/claude-sonnet-5-5", triggers: ["auto"] },
    });
    const res2 = await handleResponses(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
      withRecoveryAndRouting,
      { model: "", provider: "" },
    );
    expect(res2.status).toBe(429);
    expect(res2.headers.get("retry-after")).toBe("13828");
  });

  test("works end-to-end on stream: true pre-turn V2 compaction 429 and preserves proxy/cooldown response provenance", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: "Rate limited on streaming pre-turn compaction." },
      }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
    )) as typeof fetch;

    const meta = turnMetadata();
    const streamed = await handleResponses(
      makeRequest(compactionBody("anthropic-apikey/claude-sonnet-5-5", { stream: true }), {
        "x-codex-turn-metadata": meta,
      }),
      baseConfig(),
      { model: "", provider: "" },
    );
    expect(streamed.status).toBe(429);
    expect(streamed.headers.get("retry-after")).toBeNull();

    // Verify carryProxyError + carryCodexAccountCooldownResponse provenance survives Retry-After stripping.
    const res = await runWithCompactionRecovery(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
      baseConfig(),
      { model: "", provider: "" },
      { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
      async (_r, _c, _l, opts) => {
        opts.onRequestBodyParsed?.(compactionBody());
        const r = new Response(
          JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Cooling" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "600" } },
        );
        markProxyError(r, "cooldown", "rate_limit_exceeded");
        markCodexAccountCooldownResponse(r);
        return r;
      },
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(proxyErrorPresentation(res)).toBe("cooldown");
    expect(proxyErrorCode(res)).toBe("rate_limit_exceeded");
    expect(isCodexAccountCooldownResponse(res)).toBe(true);
  });

  test("preserves Retry-After on translated-adapter spend-limit/quota 429s and proxy quota-exhaustion responses", async () => {
    const meta = turnMetadata();
    for (const upstreamCode of [
      "api_key_spend_limit_exceeded",
      "credit_balance_exhausted",
      "billing_hard_limit_reached",
      "usage_limit_reached",
    ]) {
      globalThis.fetch = (async () => new Response(
        JSON.stringify({
          type: "error",
          error: { type: upstreamCode, code: upstreamCode, message: "Limit reached" },
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
      )) as typeof fetch;

      const res = await handleResponses(
        makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
        baseConfig(),
        { model: "", provider: "" },
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("13828");
    }

    const quotaRes = await runWithCompactionRecovery(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
      baseConfig(),
      { model: "", provider: "" },
      { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
      async (_r, _c, _l, opts) => {
        opts.onRequestBodyParsed?.(compactionBody());
        return markProxyQuotaExhaustion(new Response(
          JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Quota spent" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
        ));
      },
    );
    expect(quotaRes.status).toBe(429);
    expect(quotaRes.headers.get("retry-after")).toBe("13828");
  });

  test("enforces OCX-11 combo route denials even after combo child dispatch and ignores decorated logCtx.provider labels", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
    )) as typeof fetch;

    const meta = turnMetadata();
    const comboConfig = baseConfig({
      combos: {
        "claude-combo": {
          strategy: "failover",
          targets: [{ provider: "anthropic-apikey", model: "claude-sonnet-5-5" }],
        },
      },
      fallback: {
        routes: {
          "combo/claude-combo": { provider: false },
        },
      },
    });
    const comboRes = await handleResponses(
      makeRequest(compactionBody("combo/claude-combo"), { "x-codex-turn-metadata": meta }),
      comboConfig,
      { model: "", provider: "" },
    );
    expect(comboRes.status).toBe(429);
    expect(comboRes.headers.get("retry-after")).toBe("13828");

    // Decorated logCtx.provider (e.g. "anthropic-apikey-1") must never mask provider policy denial.
    const decoratedLogRes = await runWithCompactionRecovery(
      makeRequest(compactionBody(), { "x-codex-turn-metadata": meta }),
      baseConfig({ fallback: { providers: { "anthropic-apikey": { provider: false } } } }),
      { model: "claude-sonnet-5-5", provider: "anthropic-apikey-1" },
      { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
      async (_r, _c, _l, opts) => {
        opts.onRequestBodyParsed?.(compactionBody());
        return new Response(
          JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Cooling" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "13828" } },
        );
      },
    );
    expect(decoratedLogRes.status).toBe(429);
    expect(decoratedLogRes.headers.get("retry-after")).toBe("13828");
  });

  test("combo pre-turn compaction checks the failed child route after preserving the parent alias", async () => {
    clearComboSelectionState();
    clearComboTargetCooldowns();
    clearKeyCooldowns();
    const retryAfter = "13828";
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": retryAfter } },
    )) as typeof fetch;

    const meta = turnMetadata();
    const combo = {
      strategy: "failover" as const,
      targets: [{ provider: "anthropic-apikey", model: "claude-sonnet-5-5" }],
    };
    const deniedConfig = baseConfig({
      combos: { "claude-combo": combo },
      fallback: { routes: { "anthropic-apikey/claude-sonnet-5-5": { provider: false } } },
    });
    try {
      const deniedRes = await handleResponses(
        makeRequest(compactionBody("combo/claude-combo"), { "x-codex-turn-metadata": meta }),
        deniedConfig,
        { model: "", provider: "" },
      );
      expect(deniedRes.status).toBe(429);
      expect(deniedRes.headers.get("retry-after")).toBe(retryAfter);

      clearComboSelectionState();
      clearComboTargetCooldowns();
      clearKeyCooldowns();
      const allowedRes = await handleResponses(
        makeRequest(compactionBody("combo/claude-combo"), { "x-codex-turn-metadata": meta }),
        baseConfig({ combos: { "claude-combo": combo } }),
        { model: "", provider: "" },
      );
      expect(allowedRes.status).toBe(429);
      expect(allowedRes.headers.get("retry-after")).toBeNull();
    } finally {
      clearComboSelectionState();
      clearComboTargetCooldowns();
      clearKeyCooldowns();
    }
  });

  test.each([
    ["live", 429, "72"],
    ["captured", 429, "72"],
    ["allowed", 429, null],
    ["live", 401, null],
  ] as const)("combo checks the returned 429 provider with %s policy and a final %i", async (policy, lastStatus, expected) => {
    const calls: string[] = [];
    const provider = (name: string) => ({
      adapter: "openai-chat" as const,
      authMode: "key" as const,
      apiKey: "fixture-" + name,
      baseUrl: `https://${name}.example/v1`,
      models: ["model-" + name],
    });
    const fallback = { providers: { second: { provider: false } } };
    const config = baseConfig({
      defaultProvider: "first",
      providers: { first: provider("first"), second: provider("second") },
      combos: { chain: { strategy: "failover", targets: [
        { provider: "first", model: "model-first" },
        { provider: "second", model: "model-second" },
      ] } },
      ...(policy === "live" ? { fallback } : {}),
    });
    const log: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
      calls.push(host);
      const first = host === "first.example";
      const status = first ? 429 : lastStatus;
      return Response.json({ error: { message: "retry later", type: status === 429 ? "rate_limit_error" : "authentication_error" } }, {
        status, headers: { "retry-after": first ? "36" : "72" },
      });
    }) as typeof fetch;
    try {
      const response = await handleResponses(
        makeRequest(compactionBody("combo/chain"), { "x-codex-turn-metadata": turnMetadata() }),
        config, log,
        policy === "captured" ? { admission: { kind: "loopback", callerPolicy: { fallbackPolicies: [{ config: { fallback }, deviceIds: [] }] } } } : {},
      );
      expect(calls).toEqual(["first.example", "second.example"]);
      expect(log.routeDecision?.selected?.provider).toBe("first");
      expect(log.comboTarget?.provider).toBe(lastStatus === 401 ? "first" : "second");
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe(expected);
    } finally {
      clearComboSelectionState();
      clearComboTargetCooldowns();
      clearKeyCooldowns();
    }
  });

  test("native-passthrough preserves Retry-After on nested response.error insufficient_quota while omitting it for generic rate_limit_exceeded", async () => {
    const meta = turnMetadata();
    const nativeConfig = baseConfig({
      providers: {
        "openai-apikey": {
          adapter: "openai-responses",
          authMode: "key",
          apiKey: "fixture-openai-key",
          supportsNativeCompactionTrigger: true,
        },
      },
    });

    globalThis.fetch = (async () => new Response(
      JSON.stringify({ response: { error: { type: "insufficient_quota", code: "insufficient_quota", message: "quota" } } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
    )) as typeof fetch;

    const quotaRes = await handleResponses(
      makeRequest(compactionBody("openai-apikey/gpt-6.2-sol"), { "x-codex-turn-metadata": meta }),
      nativeConfig,
      { model: "", provider: "" },
    );
    expect(quotaRes.status).toBe(429);
    expect(quotaRes.headers.get("retry-after")).toBe("120");

    globalThis.fetch = (async () => new Response(
      JSON.stringify({ response: { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "busy" } } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
    )) as typeof fetch;

    const rateLimitRes = await handleResponses(
      makeRequest(compactionBody("openai-apikey/gpt-6.2-sol"), { "x-codex-turn-metadata": meta }),
      nativeConfig,
      { model: "", provider: "" },
    );
    expect(rateLimitRes.status).toBe(429);
    expect(rateLimitRes.headers.get("retry-after")).toBeNull();
  });
});

describe("rejected cmp_ compaction item opaque-blob recovery parity (cc-switch 34b2d96)", () => {
  const cmpItemId = "cmp_0b7a29ad463f84d9016b1a6dd17a9887d08f94a9e705348116";
  const cmpRejectionMessage =
    `The encrypted content for item ${cmpItemId} could not be verified. `
    + "Reason: Encrypted content item_id did not match the target item id.";

  test("recognizes official nested and flat SSE item_id mismatch rejections while keeping unknown reasons and LiteLLM wrappers closed", () => {
    const outboundBody = JSON.stringify({
      model: "gpt-6.2-sol",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "compaction", id: cmpItemId, encrypted_content: "gAAAA-from-other-provider" },
      ],
    });

    expect(shouldAttemptOpaqueBlobRecovery({
      status: 400,
      adapterName: "openai-responses",
      outboundBody,
      errorBody: JSON.stringify({
        error: { type: "invalid_request_error", code: null, message: cmpRejectionMessage },
      }),
      alreadyAttempted: false,
    })).toBe(true);

    expect(shouldAttemptOpaqueBlobRecovery({
      status: 400,
      adapterName: "openai-responses",
      outboundBody,
      errorBody: JSON.stringify({
        type: "error",
        code: null,
        message: cmpRejectionMessage,
      }),
      alreadyAttempted: false,
    })).toBe(true);

    // Unknown reasons remain refused.
    expect(shouldAttemptOpaqueBlobRecovery({
      status: 400,
      adapterName: "openai-responses",
      outboundBody,
      errorBody: JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: null,
          message: `The encrypted content for item ${cmpItemId} could not be verified. Reason: Signature expired.`,
        },
      }),
      alreadyAttempted: false,
    })).toBe(false);

    // LiteLLM gateway wrappers still require the explicit invalid_encrypted_content code.
    expect(shouldAttemptOpaqueBlobRecovery({
      status: 400,
      adapterName: "openai-responses",
      outboundBody,
      errorBody: JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: null,
          message: `litellm.BadRequestError: OpenAIException - ${JSON.stringify({
            error: { type: "invalid_request_error", code: null, message: cmpRejectionMessage },
          })}`,
        },
      }),
      alreadyAttempted: false,
    })).toBe(false);
  });

  test("retries once and replaces the rejected cmp_ compaction item with OPAQUE_COMPACTION_NOTE", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentBodies.push(parsed);
      if (sentBodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: { type: "invalid_request_error", code: null, message: cmpRejectionMessage },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return Response.json({
        id: "resp_after_cmp_recovery",
        object: "response",
        status: "completed",
        model: "gpt-6.2-sol",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Recovered." }] }],
      });
    }) as typeof fetch;

    const config = baseConfig();
    const res = await handleResponses(
      makeRequest({
        model: "openai-apikey/gpt-6.2-sol",
        stream: false,
        store: false,
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
          { type: "compaction", id: cmpItemId, encrypted_content: "gAAAA-from-other-provider" },
          { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAA-reasoning" },
        ],
      }),
      config,
      { model: "", provider: "" },
    );

    expect(res.status).toBe(200);
    expect(sentBodies).toHaveLength(2);
    const retryInput = sentBodies[1]!.input as Array<Record<string, unknown>>;
    expect(retryInput.some(item => item.type === "compaction")).toBe(false);
    expect(retryInput.some(item => item.type === "reasoning" && typeof item.encrypted_content === "string")).toBe(false);
    expect(JSON.stringify(retryInput)).toContain(OPAQUE_COMPACTION_NOTE);
  });
});
