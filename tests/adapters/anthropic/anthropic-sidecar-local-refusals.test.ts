import { describe, expect, test } from "bun:test";
import type { AdapterEvent, OcxParsedRequest } from "../../../src/types";
import type { ProviderAdapter } from "../../../src/adapters/base";
import { runWithWebSearch } from "../../../src/web-search/loop";
import { runWithImageBridge } from "../../../src/images/loop";
import { AnthropicAccountCooldownError } from "../../../src/oauth/anthropic-routing";
import { OAuthAccountPausedError, OAuthLoginRequiredError } from "../../../src/oauth";
import { UpstreamRetryEvidenceError } from "../../../src/lib/upstream-retry";
import { isProxyError, isProxyQuotaExhaustion, messagesLimitHeadersOf } from "../../../src/lib/client-error-body";

function makeParsed(): OcxParsedRequest {
  return {
    modelId: "claude-sonnet-4-6",
    stream: true,
    context: {
      systemPrompt: "Be concise.",
      messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
      tools: [],
    },
    options: {},
    _rawBody: { model: "anthropic/claude-sonnet-4-6", input: "Hello", stream: true },
  };
}

function makeAdapter(buildRequest: ProviderAdapter["buildRequest"]): ProviderAdapter {
  return {
    name: "anthropic",
    buildRequest,
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield { type: "done", stopReason: "stop" };
    },
  };
}

async function runWebSearchWithError(
  error: unknown,
  options: { comboAttempt?: boolean; logCtx?: { errorCode?: string } } = {},
): Promise<{ response: Response; sends: number }> {
  let sends = 0;
  const adapter = makeAdapter(() => {
    throw error;
  });
  const response = await runWithWebSearch({
    parsed: makeParsed(),
    adapter,
    incomingMeta: {
      headers: new Headers(),
      providerName: "anthropic",
      comboAttempt: options.comboAttempt === true,
      providerFetch: (async () => {
        sends++;
        return new Response("unexpected", { status: 200 });
      }) as typeof fetch,
    },
    backend: "anthropic",
    hostedTool: { type: "web_search" },
    selectedForwardHeaders: new Headers(),
    settings: { maxSearches: 1, timeoutSec: 5 },
    maxSearches: 1,
    proxyErrorContext: options.logCtx,
  });
  return { response, sends };
}

async function runImageBridgeWithError(
  error: unknown,
  options: { comboAttempt?: boolean; logCtx?: { errorCode?: string } } = {},
): Promise<{ response: Response; sends: number }> {
  let sends = 0;
  const adapter = makeAdapter(() => {
    throw error;
  });
  const response = await runWithImageBridge({
    parsed: makeParsed(),
    adapter,
    incomingMeta: {
      headers: new Headers(),
      providerName: "anthropic",
      comboAttempt: options.comboAttempt === true,
    },
    plan: {
      providerName: "xai",
      baseUrl: "https://api.x.ai/v1",
      apiKey: "synthetic-key",
      model: "grok-2-image",
      toolNames: new Set(["image_gen"]),
      artifactsKeepCount: 5,
    },
    forwardHeaders: new Headers(),
    maxRounds: 1,
    proxyErrorContext: options.logCtx,
    fetchImpl: (async () => {
      sends++;
      return new Response("unexpected", { status: 200 });
    }) as typeof fetch,
  });
  return { response, sends };
}

for (const [label, run] of [
  ["web-search loop", runWebSearchWithError],
  ["image-bridge loop", runImageBridgeWithError],
] as const) {
  describe(`${label}: local OAuth pool refusals`, () => {
    test("all accounts paused returns 403 permission_error with zero sends", async () => {
      const { response, sends } = await run(new UpstreamRetryEvidenceError([], new OAuthAccountPausedError(), false));
      expect(sends).toBe(0);
      expect(response.status).toBe(403);
      expect(isProxyError(response)).toBe(true);
      const body = await response.json() as { error: { type: string; message: string } };
      expect(body.error.type).toBe("permission_error");
      expect(body.error.message.toLowerCase()).toContain("paused");
    });

    test("all accounts signed out returns 401 authentication_error with zero sends", async () => {
      const { response, sends } = await run(new OAuthLoginRequiredError("anthropic"));
      expect(sends).toBe(0);
      expect(response.status).toBe(401);
      expect(isProxyError(response)).toBe(true);
      const body = await response.json() as { error: { type: string; message: string } };
      expect(body.error.type).toBe("authentication_error");
    });

    test("all accounts cooled on spent quota returns 429 usage_limit_reached directly", async () => {
      const resetMs = Date.now() + 120_000;
      const logCtx: { errorCode?: string } = {};
      const err = new AnthropicAccountCooldownError(120, undefined, { resetsAt: resetMs, window: "five-hour" });
      const { response, sends } = await run(err, { comboAttempt: false, logCtx });
      expect(sends).toBe(0);
      expect(response.status).toBe(429);
      expect(isProxyError(response)).toBe(true);
      expect(logCtx.errorCode).toBe("usage_limit_reached");
      expect(response.headers.get("retry-after")).toBe("120");
      expect(messagesLimitHeadersOf(response)["anthropic-ratelimit-unified-status"]).toBe("rejected");
      expect(messagesLimitHeadersOf(response)["anthropic-ratelimit-unified-representative-claim"]).toBe("five_hour");
      const body = await response.json() as { error: { type: string; code: string; resets_at?: number } };
      expect(body.error.type).toBe("usage_limit_reached");
      expect(body.error.code).toBe("usage_limit_reached");
      expect(body.error.resets_at).toBe(Math.ceil(resetMs / 1000));
    });

    test("all accounts cooled on spent quota keeps retryable rate_limit_error for comboAttempt", async () => {
      const resetMs = Date.now() + 120_000;
      const logCtx: { errorCode?: string } = {};
      const err = new AnthropicAccountCooldownError(120, undefined, { resetsAt: resetMs, window: "five-hour" });
      const { response, sends } = await run(err, { comboAttempt: true, logCtx });
      expect(sends).toBe(0);
      expect(response.status).toBe(429);
      expect(isProxyQuotaExhaustion(response)).toBe(true);
      expect(logCtx.errorCode).toBeUndefined();
      const body = await response.json() as { error: { type: string; code?: string } };
      expect(body.error.type).toBe("rate_limit_error");
      expect(body.error.code).not.toBe("usage_limit_reached");
    });

    test("transient cooldown returns 429 rate_limit_error with Retry-After and zero sends", async () => {
      const err = new AnthropicAccountCooldownError(30, undefined, null);
      const { response, sends } = await run(err);
      expect(sends).toBe(0);
      expect(response.status).toBe(429);
      expect(isProxyError(response)).toBe(true);
      expect(response.headers.get("retry-after")).toBe("30");
      const body = await response.json() as { error: { type: string } };
      expect(body.error.type).toBe("rate_limit_error");
    });
  });
}

test("web-search loop recover catch preserves local OAuth refusal as typed SSE error (not 502)", async () => {
  let buildCount = 0;
  let fetchCount = 0;
  const adapter: ProviderAdapter = {
    name: "anthropic",
    buildRequest() {
      buildCount++;
      if (buildCount === 2) throw new OAuthAccountPausedError();
      return {
        url: "https://example.test/v1/messages",
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        body: "{}",
      };
    },
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield { type: "error", status: 400, message: "Invalid signature in thinking block" };
    },
  };
  const response = await runWithWebSearch({
    parsed: makeParsed(),
    adapter,
    incomingMeta: {
      headers: new Headers(),
      providerName: "anthropic",
      providerFetch: (async () => {
        fetchCount++;
        return new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch,
    },
    backend: "anthropic",
    hostedTool: { type: "web_search" },
    selectedForwardHeaders: new Headers(),
    settings: { maxSearches: 1, timeoutSec: 5 },
    maxSearches: 1,
    thinkingRecovery: {
      prepareEvent: () => true,
      prepareHttp: async () => false,
      projectHttpFailure: async () => ({ type: "error", status: 500, message: "unused" }),
      observeIteration: () => {},
      rememberSuccess: () => {},
    } as unknown as Parameters<typeof runWithWebSearch>[0]["thinkingRecovery"],
  });
  expect(response.status).toBe(200);
  const sseText = await response.text();
  expect(fetchCount).toBe(1);
  expect(buildCount).toBe(2);
  expect(sseText).toContain("permission_error");
  expect(sseText).not.toContain("Provider unreachable");
});
